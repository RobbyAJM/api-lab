import test from 'node:test';
import assert from 'node:assert/strict';
import {
  builtinVariables,
  freezeBuiltins,
  OPEN_TEMPLATE_RE,
  readVariable,
  referencedNames,
  replaceInTemplate,
  substituteDeep,
  substituteTemplate,
  TEMPLATE_PATTERN,
  templateTokens,
} from './template.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('TEMPLATE_PATTERN matches exactly what the Rust scanner finds', () => {
  const samples = [
    '{{a}}/{{base-url}}?x={{ user.id }}',
    '{{{a}}} {{a b}} {{}} {{ }} {{$guid}} {{ $randomInt }} {{$}} {{$$x}}',
    '😀{{\ta\n}}é{{\u00a0b\ufeff}} {{\u0085c}} {{é}} {{a',
    '{"n": {{N}}, "s": "Bearer {{T}}"} {{{{x}}}}',
    '{{a|b}} {{#if y}} {{a}{{b}}',
  ];
  for (const text of samples) {
    const byPattern = [...text.matchAll(new RegExp(TEMPLATE_PATTERN, 'g'))].map((m) => ({
      start: m.index,
      end: m.index + m[0].length,
      name: m[1],
    }));
    assert.deepEqual(templateTokens(text), byPattern, text);
  }
});

test('an open template before the caret gives the name typed so far', () => {
  for (const [text, name] of [['x{{', ''], ['{{base-u', 'base-u'], ['{{ a.', 'a.'], ['{{$gu', '$gu']]) {
    assert.equal(OPEN_TEMPLATE_RE.exec(text)?.[1], name);
  }
  assert.equal(OPEN_TEMPLATE_RE.exec('{{a}} b'), null);
});

test('values are resolved through each other; keys and unknown names stay', () => {
  const vars = { 'base-url': 'https://{{host}}', host: 'x.dev' };
  assert.equal(substituteTemplate('{{ base-url }}/{{no}}/{{$guid}}', vars), 'https://x.dev/{{no}}/{{$guid}}');
  assert.equal(substituteTemplate('{{a}}', undefined), '{{a}}');
  assert.deepEqual(substituteDeep({ '{{host}}': ['{{host}}', 1, null] }, vars), { '{{host}}': ['x.dev', 1, null] });
  assert.equal(readVariable('base-url', vars), 'https://x.dev');
  assert.equal(readVariable('nope', vars), undefined);
  assert.deepEqual(referencedNames('{{base-url}}', vars), ['base-url', 'host']);
});

test('built-ins: fresh values in replaceIn, one frozen value per use in a request', () => {
  const [a, b] = replaceInTemplate('{{$guid}} {{id}}', { id: '{{$randomUUID}}' }).split(' ');
  assert.match(a, UUID);
  assert.match(b, UUID);
  assert.notEqual(a, b);
  const request = { url: '{{host}}/{{$timestamp}}', headers: { 'X-Id': '{{id}}' }, n: 1 };
  const frozen = freezeBuiltins(request, { host: 'x.dev', id: 'r-{{$guid}}' });
  assert.match(frozen.url, /^\{\{host\}\}\/\d{10}$/);
  assert.match(frozen.headers['X-Id'].slice(2), UUID);
  assert.equal(freezeBuiltins(frozen, { host: 'x.dev' }), frozen, 'nothing left: same object');
  assert.deepEqual([...builtinVariables().keys()], ['$guid', '$randomUUID', '$timestamp', '$isoTimestamp', '$randomInt']);
});
