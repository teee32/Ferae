import test from 'node:test';
import assert from 'node:assert/strict';
import {requestLog} from '../../server/logging.js';

test('access logs retain method/path/request ID without tokens, private search text or request bodies',()=>{
  const request={method:'GET',url:'/api/v1/search?q=private-research&invitation_token=private-token',id:'request-1',body:{api_key:'private-key'},headers:{cookie:'private-session'}};
  assert.deepEqual(requestLog(request),{method:'GET',url:'/api/v1/search',request_id:'request-1'});
  assert.equal(JSON.stringify(requestLog(request)).includes('private-'),false);
  assert.equal(requestLog({url:'/#recovery=private-token'}).url,'/');
});
