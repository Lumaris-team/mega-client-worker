import test from 'node:test';
import assert from 'node:assert/strict';
import './resolve.mjs';
const {directoryListing} = await import('../src/backend/mega/files.ts');

test('a folder includes every direct child in natural order without fetching subtrees',()=>{
  const children=Array.from({length:14},(_,i)=>({name:'Cours '+(14-i)+'.pdf',timestamp:1767225600,size:i}));
  children.push({name:'SVT',directory:true,children:[{name:'privé.pdf'}]});
  const listing=directoryListing(children,'École');
  assert.equal(listing.files.length,14);
  assert.equal(listing.folders.length,1);
  assert.equal(listing.truncated,false);
  assert.equal(listing.files[1].path,'École/Cours 2.pdf');
  assert.match(listing.files[1].modified,/2026|2025/);
});

test('private content preserves bytes across chunks, nested paths and empty files',async()=>{
  const {Readable}=await import('node:stream');
  const {fileContent}=await import('../src/backend/mega/files.ts');
  const storage={root:{navigate(path){
    assert.equal(path,'lumaris/files/files/Été.pdf');
    return {size:4,download(){return Readable.from([Buffer.from([0,1]),Buffer.from([250,255])]);}};
  }}};
  const res=await fileContent({},'files/Été.pdf',storage);
  assert.equal(res.headers.get('content-disposition'),'attachment');
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())],[0,1,250,255]);
  assert.equal((await fileContent({},'../invalid',storage)).status,400);
  assert.equal((await fileContent({},'',storage)).status,400);
  assert.equal((await fileContent({},' ',storage)).status,400);
  assert.equal((await fileContent({},'a\\b',storage)).status,400);
  assert.equal((await fileContent({},'a/\u0000b',storage)).status,400);
  assert.equal((await fileContent({},'empty',{root:{navigate:()=>({size:0})}})).status,200);
});

test('read rejects invalid and traversal paths with 400 before touching MEGA',async()=>{
  const {default: worker} = await import('../src/index.ts');
  for (const rawPath of ['read/..%2Fsecret','read/a%5Cb','read/%E0%A4%A','content/%E0%A4%A']) {
    const res = await worker.fetch(new Request(`https://mega.internal/${rawPath}`),{});
    assert.equal(res.status,400,rawPath);
    assert.deepEqual(await res.json(),{error:'invalid_path'});
  }
});

test('MEGA verifies signed IP rules and sends only bounded security signals',async()=>{
  const {default: worker}=await import('../src/index.ts');
  const secret='mega-security-test-key', calls=[];
  const security={fetch:async request=>{
    const raw=await request.clone().text(), timestamp=request.headers.get('X-Lumaris-Timestamp');
    const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(secret),{name:'HMAC',hash:'SHA-256'},false,['verify']);
    const signature=Uint8Array.from((request.headers.get('X-Lumaris-Signature')||'').match(/../g)||[],value=>parseInt(value,16));
    assert.equal(await crypto.subtle.verify('HMAC',key,signature,new TextEncoder().encode(`${timestamp}.${raw}`)),true);
    calls.push(JSON.parse(raw));
    return request.url.endsWith('/ip-check')?Response.json({blocked:true}):Response.json({accepted:true});
  }};
  const blocked=await worker.fetch(new Request('https://mega.internal/list/files',{headers:{'X-Lumaris-Client-IP':'192.0.2.7'}}),{
    SECURITY_CLIENT:security,SECURITY_SERVICE_SECRET:secret,
  });
  assert.equal(blocked.status,403);
  assert.deepEqual(calls,[{ip:'192.0.2.7'}]);

  const noSecret=await worker.fetch(new Request('https://mega.internal/list/files',{headers:{'X-Lumaris-Client-IP':'192.0.2.7'}}),{SECURITY_CLIENT:security});
  assert.equal(noSecret.status,503);
});
