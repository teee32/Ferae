import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

test('PDF source build identities preserve legacy metadata and reject invalid component IDs',async()=>{
  const {pdfSourceMetadata}=await import('../../server/pdf/client.js');
  const old={source_id:'source-1',engine_version:'22.12.0',pages:2};
  assert.deepEqual(pdfSourceMetadata(old),{source_id:'source-1',engine_version:'22.12.0',page_count:2});
  const a=pdfSourceMetadata({...old,engine_build_id:'debian-22.12.0+security.1'});
  const b=pdfSourceMetadata({...old,engine_build_id:'debian-22.12.0+security.2'});
  assert.notEqual(a.engine_version,b.engine_version);
  assert.equal(a.engine_version,'22.12.0@debian-22.12.0+security.1');
  for(const engine_build_id of ['',null,42,'/unsafe','with space','x'.repeat(97)])assert.throws(()=>pdfSourceMetadata({...old,engine_build_id}),{code:'pdf_metadata_invalid'});
});

test('PDF capacity stays retryable and page responses cannot cross a pinned build identity',async()=>{
  const {fetchPageText,fetchPageImage,pdfSourceMetadata,serviceRequest}=await import('../../server/pdf/client.js');
  const saved=Object.fromEntries(['PDF_SERVICE_URL','PDF_SERVICE_TOKEN','PDF_SERVICE_TOKEN_FILE'].map(key=>[key,process.env[key]]));
  const server=createServer((request,response)=>{
    if(request.url==='/busy'){response.writeHead(503,{'Retry-After':'2'});response.end('busy');return;}
    response.writeHead(200,{'Content-Type':'application/xml','X-PDF-Engine-Version':'22.12.0','X-PDF-Engine-Build-Id':'build-b'});response.end('<doc/>');
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  process.env.PDF_SERVICE_URL=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;process.env.PDF_SERVICE_TOKEN='test-pdf-token-at-least-24-characters';delete process.env.PDF_SERVICE_TOKEN_FILE;
  try{
    await assert.rejects(serviceRequest('/busy'),{statusCode:503,code:'pdf_service_busy'});
    const source=pdfSourceMetadata({source_id:'source-1',engine_version:'22.12.0',engine_build_id:'build-a',pages:1});
    await assert.rejects(fetchPageText(source,1),{statusCode:409,code:'pdf_engine_changed'});
    await assert.rejects(fetchPageImage(source,1),{statusCode:409,code:'pdf_engine_changed'});
    const legacy=pdfSourceMetadata({source_id:'source-1',engine_version:'22.12.0',pages:1});
    await assert.rejects(fetchPageText(legacy,1),{statusCode:409,code:'pdf_engine_changed'});
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  }
});
