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
