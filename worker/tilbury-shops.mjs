import Stripe from 'stripe';

const SITE='https://web-by-elie.com';
const BACKEND='https://photosbyelie-checkout-mock.ec92009.workers.dev';
const TTL=30*86400;
const KIT_AMOUNT=1599;
const OFFER='usd-1599';
const TERMS='2026-12-13-usd1599';
const CATALOG={
 'easier-week':{name:'The Easier Week Kit',host:'June Rowan',page:'june.rowan',amount:KIT_AMOUNT,standard_amount:1500},
 'before-you-spend':{name:'Before You Spend Kit',host:'Nora Vela',page:'nora.vela',amount:KIT_AMOUNT,standard_amount:1900},
 'tech-proof':{name:'The Tech Proof Kit',host:'Alex Ward',page:'alex.ward',amount:KIT_AMOUNT,standard_amount:99},
 'say-it-clearly':{name:'Say It Clearly',host:'Elena Brooks',page:'elena.brooks',amount:KIT_AMOUNT,standard_amount:1500},
};
const cors={'access-control-allow-origin':SITE,'access-control-allow-methods':'GET,POST,OPTIONS','access-control-allow-headers':'content-type,idempotency-key','vary':'Origin'};
const headers={...cors,'cache-control':'private, no-store','cdn-cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff'};
const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{...headers,'content-type':'application/json'}});
const key=id=>'tilbury:order:'+id;
const read=(env,k)=>env.ORDERS_KV.get(k,'json');
const save=(env,k,v)=>env.ORDERS_KV.put(k,JSON.stringify(v),{expirationTtl:v.created?Math.max(60,Math.floor(v.created+TTL-Date.now()/1000)):TTL});
const client=env=>new Stripe(env.STRIPE_SECRET_KEY,{apiVersion:'2026-08-26.dahlia',httpClient:Stripe.createFetchHttpClient(),maxNetworkRetries:2});

/** Authenticate administrative provisioning using the existing local PBE connector. */
function owner(request,env){
 const token=request.headers.get('authorization')?.replace(/^Bearer /,'')||'';
 const tokens=JSON.parse(env.OWNER_CONNECTOR_TOKENS_JSON||'{}');
 return token.length>=24&&Object.values(tokens).some(v=>typeof v==='string'&&v===token);
}

/** Create only the fixed Tilbury products, prices and dedicated webhook. */
async function setup(request,env,stripe){
 if(!owner(request,env))return json({error:'Unauthorized'},401);
 const config=await read(env,'tilbury:configuration')||{products:{}};
 if(config.setup_locked)return json({ready:true,products:config.products,webhook:config.webhook,automatic_tax:config.automatic_tax,tax_registration_status:config.tax_registration_status,merchant:config.merchant});
 for(const [sku,p] of Object.entries(CATALOG)){
  if(!await env.PRIVATE_MEDIA.head('tilbury/products/'+sku+'.zip'))return json({error:'Product file is missing: '+sku},409);
  const id='tilbury_'+sku.replaceAll('-','_')+'_v1';
  let product;try{product=await stripe.products.retrieve(id)}catch(e){if(e.code!=='resource_missing')throw e;product=await stripe.products.create({id,name:p.name,description:p.host+' digital kit from Web By Elie. One-time purchase; personal use.',metadata:{tilbury:'v1',sku}}, {idempotencyKey:'tilbury-product-'+sku+'-v1'})}
  const price=await kitPrice(stripe,sku,product.id);
  config.products[sku]={product:product.id,price:price.id,amount:KIT_AMOUNT};
  await save(env,'tilbury:configuration',config);
 }
 // Keep durable configuration longer than order records.
 let secret=await env.ORDERS_KV.get('tilbury:webhook-secret');
 const url=BACKEND+'/tilbury/webhook';
 let endpoint=(await stripe.webhookEndpoints.list({limit:100})).data.find(e=>e.url===url);
 if(endpoint&&!secret){await stripe.webhookEndpoints.del(endpoint.id);endpoint=null}
 if(!endpoint){
  endpoint=await stripe.webhookEndpoints.create({url,description:'Web By Elie — Tilbury digital product delivery',enabled_events:['checkout.session.completed','checkout.session.async_payment_succeeded','charge.refunded','charge.dispute.created'],api_version:'2026-08-26.dahlia'});
  await env.ORDERS_KV.put('tilbury:webhook-secret',endpoint.secret);
 }
 config.webhook=endpoint.id;
 try{config.automatic_tax=(await stripe.tax.registrations.list({status:'active',limit:1})).data.length>0;config.tax_registration_status=config.automatic_tax?'active':'none_found'}catch{config.automatic_tax=false;config.tax_registration_status='unavailable'}
 const account=await stripe.accounts.retrieve();config.merchant={id:account.id,name:account.business_profile?.name||account.settings?.dashboard?.display_name||'Photos By Elie',charges_enabled:account.charges_enabled};
 if(!account.charges_enabled)throw new Error('Stripe charges are not enabled');
 config.current_offer={active:true,amount:KIT_AMOUNT,currency:'usd',version:TERMS};
 config.setup_locked=true;
 await env.ORDERS_KV.put('tilbury:configuration',JSON.stringify(config));
 return json({ready:true,products:config.products,webhook:config.webhook,automatic_tax:config.automatic_tax,tax_registration_status:config.tax_registration_status,merchant:config.merchant});
}

/* Reuse one immutable Stripe Price per kit. Never accept a client-supplied amount. */
async function kitPrice(stripe,sku,product){
 const lookup=product+'_usd_1599_v1';
 let price=(await stripe.prices.list({lookup_keys:[lookup],active:true,limit:1})).data[0];
 if(!price)price=await stripe.prices.create({product,currency:'usd',unit_amount:KIT_AMOUNT,tax_behavior:'exclusive',lookup_key:lookup,metadata:{tilbury:'v1',sku,offer:OFFER}},{idempotencyKey:'tilbury-'+OFFER+'-'+sku+'-v1'});
 if(!price.id||!price.active||price.unit_amount!==KIT_AMOUNT||price.currency!=='usd'||price.product!==product||price.recurring)throw new Error('Unexpected kit price');
 return price;
}

/** Stage all four one-time prices before changing defaults. Retain every prior entitlement. */
async function activatePrice1599(request,env,stripe){
 if(!owner(request,env))return json({error:'Unauthorized'},401);
 const config=await read(env,'tilbury:configuration');
 if(!config?.setup_locked)return json({error:'Initial setup is incomplete'},409);
 const before=JSON.stringify(config);
 for(const sku of Object.keys(CATALOG)){
  const entry=config.products[sku];
  if(entry?.product!=='tilbury_'+sku.replaceAll('-','_')+'_v1'||!entry.price)throw new Error('Unexpected product configuration');
 }
 for(const sku of Object.keys(CATALOG)){
  const entry=config.products[sku];
  const price=await kitPrice(stripe,sku,entry.product);
  entry.previous_prices=entry.previous_prices||[];
  if(entry.price!==price.id&&!entry.previous_prices.some(v=>v.price===entry.price))entry.previous_prices.push({price:entry.price,amount:entry.amount??0});
  entry.price=price.id;entry.amount=KIT_AMOUNT;
 }
 for(const sku of Object.keys(CATALOG)){
  const entry=config.products[sku];
  const product=await stripe.products.update(entry.product,{default_price:entry.price});
  if(product.id!==entry.product||product.default_price!==entry.price||!product.active)throw new Error('Kit default price not verified');
 }
 if(JSON.stringify(await read(env,'tilbury:configuration'))!==before)throw new Error('Shop configuration changed');
 // Save the complete catalog together; old completed purchases keep their entitlements.
 config.intro_offer={...config.intro_offer,active:false,ended_at:config.intro_offer?.ended_at||new Date().toISOString()};
 config.current_offer={active:true,amount:KIT_AMOUNT,currency:'usd',version:TERMS};
 await env.ORDERS_KV.put('tilbury:configuration',JSON.stringify(config));
 let after,expired=0;
 do{
  const page=await stripe.checkout.sessions.list({status:'open',limit:100,...(after?{starting_after:after}:{})});
  for(const session of page.data)if(session.metadata?.tilbury==='v1'&&Object.hasOwn(CATALOG,session.metadata.sku)&&session.metadata.offer!==OFFER){
   try{await stripe.checkout.sessions.expire(session.id);expired++}catch(e){if(e.code!=='checkout_session_not_open')throw e}
  }
  after=page.has_more?page.data.at(-1)?.id:undefined;
 }while(after);
 return json({active:true,amount:KIT_AMOUNT,currency:'usd',products:config.products,expired_old_checkouts:expired});
}

/** Provision only the approved Alex ZIP and fixed one-time price; retain all existing shops. */
async function setupTechProof(request,env,stripe){
 if(!owner(request,env))return json({error:'Unauthorized'},401);
 if(request.headers.get('content-type')!=='application/zip')return json({error:'Expected the approved ZIP'},415);
 if(Number(request.headers.get('content-length')||0)>500000)return json({error:'File too large'},413);
 const chunks=[];let size=0;const reader=request.body?.getReader();
 if(!reader)return json({error:'Product file is required'},400);
 while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>500000){await reader.cancel();return json({error:'File too large'},413);}chunks.push(value);}
 const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
 const sha=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
 if(sha!=='6140174d891acd121113dd5bf4fa7769c319c3f63e80ea7bac9df5e89a2ea433')return json({error:'The file does not match the approved product'},400);
 const config=await read(env,'tilbury:configuration');
 if(!config?.setup_locked||!config.webhook||!config.current_offer?.active)return json({error:'Existing shop setup must be ready'},409);
 const sku='tech-proof',id='tilbury_tech_proof_v1';
 await env.PRIVATE_MEDIA.put('tilbury/products/tech-proof.zip',bytes,{httpMetadata:{contentType:'application/zip'},customMetadata:{sha256:sha}});
 const file=await env.PRIVATE_MEDIA.head('tilbury/products/tech-proof.zip');
 if(file?.size!==bytes.byteLength||file.customMetadata?.sha256!==sha)throw new Error('Product storage verification failed');
 let product;
 try{product=await stripe.products.retrieve(id);}catch(e){if(e.code!=='resource_missing')throw e;product=await stripe.products.create({id,name:'The Tech Proof Kit',description:'Alex Ward digital kit: seven-lesson field guide, seven-page workbook, offline calculator and editable checklists. One-time purchase; personal or internal use.',metadata:{tilbury:'v1',sku}},{idempotencyKey:'tilbury-product-tech-proof-v1'});}
 if(product.deleted||product.id!==id)throw new Error('Unexpected Alex product');
 const price=await kitPrice(stripe,sku,id);
 const prior=config.products[sku];
 if(prior&&(prior.product!==id||prior.price!==price.id||prior.amount!==KIT_AMOUNT))throw new Error('Existing Alex configuration differs');
 await stripe.products.update(id,{default_price:price.id,description:'Alex Ward digital kit: eight-page seven-lesson field guide, seven-page workbook, offline calculator and two CSV checklists. One-time purchase; personal or internal use.'});
 const latest=await read(env,'tilbury:configuration');
 if(!latest?.setup_locked||latest.webhook!==config.webhook)throw new Error('Shop configuration changed; retry provisioning');
 const current=latest.products[sku];
 if(current&&(current.product!==id||current.price!==price.id||current.amount!==KIT_AMOUNT))throw new Error('Alex configuration changed');
 latest.products[sku]={...current,product:id,price:price.id,amount:KIT_AMOUNT};
 await env.ORDERS_KV.put('tilbury:configuration',JSON.stringify(latest));
 return json({ready:true,sku,product:id,price:price.id,amount:KIT_AMOUNT,currency:'usd',recurring:false,zip_bytes:file.size,sha256:sha,webhook:config.webhook});
}

/** Start a server-priced Checkout Session; the request cannot choose an amount. */
async function checkout(request,env,stripe){
 if(request.headers.get('origin')!==SITE)return json({error:'Open checkout from the product page.'},403);
 if(Number(request.headers.get('content-length'))>2048)return json({error:'Request too large'},413);
 const body=await request.json();const p=CATALOG[body.sku];
 if(!Object.hasOwn(CATALOG,body.sku)||!p||body.digitalConsent!==true||body.termsConsent!==true)return json({error:'Choose a product and accept the purchase terms.'},400);
 const email=typeof body.email==='string'?body.email.trim():'';
 if(email.length>254||! /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return json({error:'Enter a valid email address for your kit.'},400);
 const attempt=request.headers.get('idempotency-key')||'';
 if(!/^[a-zA-Z0-9-]{20,80}$/.test(attempt))return json({error:'Invalid checkout request'},400);
 const config=await read(env,'tilbury:configuration');
 if(!config?.products[body.sku]?.price||config.products[body.sku].amount!==p.amount||!config.current_offer?.active)return json({error:'The shop is being updated. Please try again shortly.'},503);
 if(body.offer!==OFFER)return json({error:'The price has changed. Reload the shop and review the current price before continuing.'},409);
 const orderId='tilbury-'+attempt;
 const metadata={tilbury:'v1',sku:body.sku,order_id:orderId,terms_version:TERMS,digital_delivery_consent:'yes',offer:OFFER,letter_opt_in:body.letterOptIn===true?'yes':'no',letter_consent_version:'2026-10-16-v1'};
 const session=await stripe.checkout.sessions.create({mode:'payment',customer_email:email,line_items:[{price:config.products[body.sku].price,quantity:1}],
  success_url:SITE+'/creators.order?session_id={CHECKOUT_SESSION_ID}',cancel_url:SITE+'/'+p.page+'#shop',
  metadata,client_reference_id:orderId,automatic_tax:{enabled:config.automatic_tax===true},
  consent_collection:{terms_of_service:'required'},
  custom_text:{terms_of_service_acceptance:{message:'I agree to the [Web By Elie digital product terms]('+SITE+'/creators.terms).'},submit:{message:'One-time US$15.99 digital kit from Web By Elie. No subscription or automatic renewal.'}},
  integration_identifier:'tilbury_shop_rkmvpsaj',expires_at:Math.floor(Date.now()/1000)+1800,
 },{idempotencyKey:'tilbury-usd1599-checkout-'+body.sku+'-'+attempt});
 await save(env,key(session.id),{session:session.id,sku:body.sku,orderId,status:'pending',created:session.created});
 return json({url:session.url});
}

/** Confirm Stripe payment, product, amount, age and refund state before delivery. */
async function paidSession(id,env,stripe){
 if(!/^cs_live_[A-Za-z0-9_]{20,200}$/.test(id))return null;
 const session=await stripe.checkout.sessions.retrieve(id,{expand:['payment_intent.latest_charge']});
 const p=CATALOG[session.metadata?.sku];
 if(!p||session.metadata.tilbury!=='v1'||session.status!=='complete'||session.currency!=='usd'||Date.now()/1000-session.created>TTL)return null;
 const config=await read(env,'tilbury:configuration');
 const entry=config?.products[session.metadata.sku];
 if(!entry)return null;
 const items=await stripe.checkout.sessions.listLineItems(id,{limit:2});
 if(items.data.length!==1||items.data[0].quantity!==1||items.data[0].price?.product!==entry.product)return null;
 const accepted=[{price:entry.price,amount:entry.amount??0},{price:entry.standard_price,amount:p.standard_amount},...(entry.previous_prices||[])].find(v=>v.price&&v.price===items.data[0].price?.id);
 if(!accepted||session.amount_subtotal!==accepted.amount)return null;
 const free=accepted.amount===0&&session.amount_total===0&&session.payment_status==='no_payment_required'&&session.payment_intent==null;
 if(!free){
  if(accepted.amount<=0||session.payment_status!=='paid'||session.amount_total<accepted.amount)return null;
  const charge=session.payment_intent?.latest_charge;
  if(!charge||typeof charge==='string'||charge.refunded||charge.amount_refunded>0||charge.disputed)return null;
 }
 return session;
}

/** Persist an entitlement and send one recovery email using Resend idempotency. */
async function fulfill(session,env,requireEmail=false){
 const sku=session.metadata.sku,p=CATALOG[sku];
 const prior=await read(env,key(session.id));
 const free=session.amount_total===0;
 const record={...prior,session:session.id,sku,orderId:session.metadata.order_id,status:free?'free':'paid',created:session.created,expires:session.created+TTL};
 await save(env,key(session.id),record);
 const email=session.customer_details?.email||session.customer_email;
 if(email&&session.metadata.letter_opt_in==='yes'&&!prior?.letter_recorded){
  await subscribeLetter(email,sku,session.created,env);record.letter_recorded=true;await save(env,key(session.id),record);
 }
 if(!prior?.email_sent&&email&&env.RESEND_API_KEY){
  const recovery=SITE+'/creators.order?session_id='+encodeURIComponent(session.id);
  const r=await fetch('https://api.resend.com/emails',{method:'POST',headers:{authorization:'Bearer '+env.RESEND_API_KEY,'content-type':'application/json','idempotency-key':'tilbury-delivery-'+session.id},body:JSON.stringify({from:env.ORDER_EMAIL_FROM,to:[email],reply_to:'hello@web-by-elie.com',subject:'Your '+p.name+' — Web By Elie',text:(free?'Thank you for claiming your free introductory kit. No payment is due and no future charge is created.':'Thank you for your purchase from Web By Elie.')+'\n\nOpen your private delivery page:\n'+recovery+'\n\nDownloads are available for 30 days after your order. Keep your ZIP and this email. This link grants access to your kit; do not share it.\n\nNeed help? Reply to hello@web-by-elie.com with your order email and reference. Never send card details.\n\nThe presenter '+p.host+' is a fictional AI creator. No subscription is included.'})});
  if(!r.ok){if(requireEmail)throw new Error('Delivery email could not be sent')}
  else{record.email_sent=true;await save(env,key(session.id),record);}
 }
 return record;
}

/** Store only completed, explicit letter opt-ins outside expiring delivery records. */
async function subscribeLetter(email,sku,created,env){
 const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(email.toLowerCase()));
 const id=Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join('');
 const k='tilbury:letter:'+id,prior=await read(env,k);
 // A replay of an old checkout must not reverse a later unsubscribe.
 if(prior?.last_order_created>=created)return;
 const token=prior?.unsubscribe_token||crypto.randomUUID();
 await env.ORDERS_KV.put(k,JSON.stringify({...prior,email,status:'subscribed',source:'completed-kit',sku,consent_version:'2026-10-16-v1',consented_at:new Date(created*1000).toISOString(),last_order_created:created,unsubscribe_token:token}));
 await env.ORDERS_KV.put('tilbury:letter-token:'+token,id);
}

/** Show an explicit confirmation form; GET requests never change consent. */
async function unsubscribeLetter(request,env,url){
 const token=url.searchParams.get('token')||'';
 if(!/^[a-f0-9-]{36}$/.test(token))return json({error:'Invalid unsubscribe link'},400);
 const id=await env.ORDERS_KV.get('tilbury:letter-token:'+token);
 if(!id)return json({error:'Unsubscribe link unavailable. Email hello@web-by-elie.com.'},404);
 if(request.method==='POST'){
  const k='tilbury:letter:'+id,record=await read(env,k);
  if(record){record.status='unsubscribed';record.unsubscribed_at=new Date().toISOString();await env.ORDERS_KV.put(k,JSON.stringify(record));}
 }
 const done=request.method==='POST';
 return new Response('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Web By Elie letters</title><main style="max-width:38rem;margin:10vh auto;padding:2rem;font:18px system-ui"><h1>'+ (done?'You are unsubscribed.':'Unsubscribe from our letters?')+'</h1><p>'+(done?'You will not receive future letters. Your kit remains yours.':'This changes only future letters from Web By Elie; it does not affect your download.')+'</p>'+(done?'':'<form method="post"><button style="padding:1rem">Unsubscribe</button></form>')+'</main></html>',{headers:{...headers,'content-type':'text/html; charset=utf-8','content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'"}});
}

/** Validate a dedicated webhook before invoking the same idempotent fulfillment. */
async function webhook(request,env,stripe){
 const secret=await env.ORDERS_KV.get('tilbury:webhook-secret');if(!secret)return json({error:'Not configured'},503);
 let event;try{event=await stripe.webhooks.constructEventAsync(await request.text(),request.headers.get('stripe-signature'),secret,300,Stripe.createSubtleCryptoProvider())}catch{return json({error:'Invalid signature'},400)}
 if(event.type==='checkout.session.completed'||event.type==='checkout.session.async_payment_succeeded'){
  const s=event.data.object;if(s.metadata?.tilbury==='v1'&&['paid','no_payment_required'].includes(s.payment_status)){
   const paid=await paidSession(s.id,env,stripe);if(paid)await fulfill(paid,env,true);
  }
 }
 // Every download checks current refund/dispute status directly with Stripe.
 return json({received:true});
}

/** Handle only the Tilbury namespace; delegate all PBE behavior unchanged. */
export async function handleTilbury(request,env){
 const url=new URL(request.url),path=url.pathname;
 if(!path.startsWith('/tilbury/')&&path!=='/stripe-webhook')return null;
 if(path==='/stripe-webhook'){
  const copy=await request.clone().text();let parsed;try{parsed=JSON.parse(copy)}catch{return null}
  if(parsed?.data?.object?.metadata?.tilbury!=='v1')return null;
  try{const stripe=client(env);await stripe.webhooks.constructEventAsync(copy,request.headers.get('stripe-signature'),env.STRIPE_WEBHOOK_SECRET,300,Stripe.createSubtleCryptoProvider());return json({received:true,namespace:'tilbury'})}catch{return json({error:'Invalid signature'},400)}
 }
 try{
  const stripe=client(env);
  if(request.method==='OPTIONS')return new Response(null,{status:204,headers});
  if(path==='/tilbury/unsubscribe'&&['GET','POST'].includes(request.method))return await unsubscribeLetter(request,env,url);
  if(path==='/tilbury/setup'&&request.method==='POST')return await setup(request,env,stripe);
  if(path==='/tilbury/setup-tech-proof'&&request.method==='POST')return await setupTechProof(request,env,stripe);
  if(path==='/tilbury/price-1599'&&request.method==='POST')return await activatePrice1599(request,env,stripe);
  if(path==='/tilbury/checkout'&&request.method==='POST')return await checkout(request,env,stripe);
  if(path==='/tilbury/webhook'&&request.method==='POST')return await webhook(request,env,stripe);
  if(path==='/tilbury/catalog'&&request.method==='GET'){const c=await read(env,'tilbury:configuration');return json({ready:!!c?.webhook,products:CATALOG})}
  if((path==='/tilbury/order'||path==='/tilbury/download')&&request.method==='GET'){
   const id=url.searchParams.get('session_id')||'';
   const session=await paidSession(id,env,stripe);
   if(!session)return json({error:'Payment is pending, access has expired, or this order is unavailable.'},403);
   const record=await fulfill(session,env),p=CATALOG[record.sku];
   if(path==='/tilbury/order')return json({paid:record.status==='paid',free:record.status==='free',name:p.name,host:p.host,page:p.page,expires:record.expires,download:BACKEND+'/tilbury/download?session_id='+encodeURIComponent(id)});
   const file=await env.PRIVATE_MEDIA.get('tilbury/products/'+record.sku+'.zip');
   if(!file)return json({error:'Download temporarily unavailable; please contact support.'},503);
   return new Response(file.body,{headers:{...headers,'content-type':'application/zip','content-disposition':'attachment; filename="'+record.sku+'.zip"'}});
  }
  return json({error:'Not found'},404);
 }catch(e){console.error('Tilbury request failed',e.type||e.name,e.code||'');return json({error:'This request could not be completed. Please try again or contact hello@web-by-elie.com.'},502)}
}
