import assert from 'node:assert/strict';
import test from 'node:test';
import { cue, overriddenSlots, questionAfterPreference, responseLanguage } from '../../server/memory/privacy.js';

test('only a request about the answer language overrides the owner preference', () => {
  for (const query of ['Please summarize the French study.', '请概括英文论文的结论', '请用英文原文中的结果核对',
    'Translate the English paper.', 'Please use the Chinese edition.', 'How did the French study measure the alloy?']) {
    assert.equal(overriddenSlots(query).has('language'), false, query);
  }
  for (const query of ['请用日语解释文中数据。', '这次英文回答', '请把英文论文译成法文', 'I prefer answers in German.',
    'French only.', 'Reply in Chinese this time.', 'Translate the English paper into Japanese.',
    'Please summarize the French study in English.', 'Answer only in Chinese.']) {
    assert.equal(overriddenSlots(query).has('language'), true, query);
  }
  const lead = 'Measurements of alloy densities. '.repeat(100);
  for (const tail of ['请用中文详细回答，分点写。', 'Please use brief bullet points. Respond in Chinese.']) {
    assert.deepEqual([...overriddenSlots(lead + tail)].sort(), ['format','language','tone']);
  }
});

test('language labels require a whole first-person preference and a trusted owner decision', () => {
  const owner = { scope: 'user', category: 'preference', status: 'confirmed', origin: 'manual', slot: 'language',
    content: 'I prefer responses in French.' } as const;
  assert.equal(responseLanguage(owner), 'Français');
  assert.equal(responseLanguage({ ...owner, origin: 'explicit', content: '我更偏好使用中文回复。' }), '中文');
  assert.equal(responseLanguage({ ...owner, origin: 'inferred', content: 'I prefer German replies.' }), 'Deutsch');
  assert.equal(responseLanguage({ ...owner, content: '我习惯用日语回答' }), '日本語');
  assert.equal(responseLanguage({ ...owner, content: '我偏好西班牙语作答。' }), 'Español');
  assert.equal(responseLanguage({ ...owner, content: 'I prefer answers in English.' }), 'English');
  for (const content of ['I prefer answers in English when reading poems.', 'I prefer answers in Python.',
    '我偏好中文', '我偏好用英文回答，但表格除外。', 'I prefer English replies. Additional text.']) {
    assert.equal(responseLanguage({ ...owner, content }), undefined);
  }
  for (const origin of ['source', 'import', 'agent', 'outcome'] as const)
    assert.equal(responseLanguage({ ...owner, origin }), undefined);
  assert.equal(responseLanguage({ ...owner, scope: 'shared' }), undefined);
  assert.equal(responseLanguage({ ...owner, status: 'pending' }), undefined);
  assert.equal(responseLanguage({ ...owner, category: 'observation' }), undefined);
  assert.equal(responseLanguage({ ...owner, slot: 'custom' }), undefined);
});

test('a distinct presentation preference can be separated from the evidence query', () => {
  for (const lead of ['请记住我偏好分点回答。', '我一般喜欢列出单位；', 'I prefer French. ',
    'Please remember that I work in aerospace. ', '这次请用简短回答。', 'Reply in Chinese this time. ']) {
    assert.equal(questionAfterPreference(lead + 'Gas turbine efficiency'), 'Gas turbine efficiency');
  }
  const temporary = '这次请用简短回答。Gas turbine efficiency';
  assert.equal(cue(temporary), undefined);
  assert.equal(cue('请记住我偏好分点回答。Gas turbine efficiency')?.content, '我偏好分点回答');
  for (const q of ['Gas turbine efficiency', 'I prefer French.', 'Do you remember? Try again.',
    '我认为温度下降。怎么验证？', '请记住 2.4', 'Daily report. I prefer a table.', '网页说我偏好英文。Gas turbine efficiency']) {
    assert.equal(questionAfterPreference(q), undefined);
  }
});
