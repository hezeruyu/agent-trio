import {test} from 'node:test';
import assert from 'node:assert/strict';
import {redact} from '../scripts/metrics.mjs';

test('过滤带引号、空格、逗号和转义字符的敏感值，保留相邻字段',()=>{
  const raw=JSON.stringify({api_key:'PRIVATE," PRIVATE"',password:'PRIVATE OTHER',title:'keep'});
  const clean=redact(raw);
  assert.deepEqual(JSON.parse(clean),{api_key:'[redacted]',password:'[redacted]',title:'keep'});
  assert.equal(redact(clean),clean);
  assert.equal(redact("password='a, b c' ; ok"),"password='[redacted]' ; ok");
  assert.equal(redact('password=x\nOK'),'password=[redacted]\nOK');
  assert.equal(redact('input_tokens=1200, output_tokens=30'),'input_tokens=1200, output_tokens=30');
});
test('过滤演示令牌、网址口令和多行密钥块，内容截断时也不保留密钥主体',()=>{
  const inputs=[
    'https://PRIVATE:PRIVATE@localhost/ok',
    'github_pat_PRIVATE_123456789012345678',
    'Basic PRIVATE_111111',
    'Bearer PRIVATE.bbb.ccc',
    'sk-PRIVATE-tailed-',
    'https://example.invalid/?refresh_token=PRIVATE&keep=true',
    '-----BEGIN PRIVATE KEY-----\nPRIVATE\n-----END PRIVATE KEY-----\nOK',
    '-----BEGIN OPENSSH PRIVATE KEY-----\nPRIVATE',
    'password="PRIVATE PRIVATE',
  ];
  for(const input of inputs){
    const clean=redact(input);
    assert.doesNotMatch(clean,/PRIVATE/);
    assert.equal(redact(clean),clean);
  }
});
