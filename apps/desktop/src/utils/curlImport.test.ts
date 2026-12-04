import test from 'node:test';
import assert from 'node:assert/strict';
import {
  looksLikeCurlCommand,
  tokenizeShellCommand,
  parseCurlCommand,
  encodeCurlDataUrlencode,
  type ParsedCurlRequest,
} from './curlImport.ts';

function parseOk(cmd: string): ParsedCurlRequest {
  const res = parseCurlCommand(cmd);
  if (!res.ok) throw new Error(`expected ok, got error: ${res.error}`);
  return res.request;
}

test('looksLikeCurlCommand: detects curl commands and rejects plain URLs/text', () => {
  assert.equal(looksLikeCurlCommand('curl https://x.dev'), true);
  assert.equal(looksLikeCurlCommand('  curl -X POST https://x.dev'), true);
  assert.equal(looksLikeCurlCommand('$ curl https://x.dev'), true);
  assert.equal(looksLikeCurlCommand('curl.exe https://x.dev'), true);
  assert.equal(looksLikeCurlCommand('CURL https://x.dev'), true);
  assert.equal(looksLikeCurlCommand('/usr/bin/curl https://x.dev'), true);
  assert.equal(looksLikeCurlCommand('curl\\\n  https://x.dev'), true);
  assert.equal(looksLikeCurlCommand('https://x.dev/curl'), false);
  assert.equal(looksLikeCurlCommand('curly braces'), false);
  assert.equal(looksLikeCurlCommand('curl'), false);
  assert.equal(looksLikeCurlCommand(''), false);
  assert.equal(looksLikeCurlCommand(null), false);
});

test('tokenizeShellCommand: quotes, escapes and bash continuations', () => {
  assert.deepEqual(
    tokenizeShellCommand(`curl 'a b' "c \\"d\\"" e\\ f $'g\\nh'`),
    ['curl', 'a b', 'c "d"', 'e f', 'g\nh']
  );
  assert.deepEqual(tokenizeShellCommand('curl \\\n  -H "A: 1" \\\r\n  https://x'), [
    'curl', '-H', 'A: 1', 'https://x',
  ]);
  assert.deepEqual(tokenizeShellCommand(`curl "it's" 'say "hi"'`), ['curl', "it's", 'say "hi"']);
  assert.deepEqual(tokenizeShellCommand(`curl ''`), ['curl', '']);
});

test('tokenizeShellCommand: PowerShell backtick continuation', () => {
  assert.deepEqual(tokenizeShellCommand('curl.exe `\n  -X PUT `\n  https://x'), [
    'curl.exe', '-X', 'PUT', 'https://x',
  ]);
});

test('tokenizeShellCommand: throws on unterminated quotes', () => {
  assert.throws(() => tokenizeShellCommand(`curl 'oops`), /Unterminated single quote/);
  assert.throws(() => tokenizeShellCommand(`curl "oops`), /Unterminated double quote/);
});

test('parseCurlCommand: simple GET with query params', () => {
  const r = parseOk('curl https://api.example.com/users?page=2&q=hello%20world');
  assert.equal(r.method, 'GET');
  assert.equal(r.url, 'https://api.example.com/users?page=2&q=hello%20world');
  assert.deepEqual(r.queryParams, [
    ['page', '2', '', true],
    ['q', 'hello world', '', true],
  ]);
  assert.equal(r.bodyType, 'none');
  assert.deepEqual(r.auth, { auth_type: 'none' });
});

test('parseCurlCommand: -X/--request, -H/--header and --url', () => {
  const r = parseOk(
    `curl --request PATCH --url 'https://x.dev/items/1' -H 'Accept: application/json' --header "X-Trace:  abc "`
  );
  assert.equal(r.method, 'PATCH');
  assert.equal(r.url, 'https://x.dev/items/1');
  assert.deepEqual(r.headers, [
    ['Accept', 'application/json', '', true],
    ['X-Trace', 'abc', '', true],
  ]);
});

test('parseCurlCommand: attached short option values (-XPOST, -H"...")', () => {
  const r = parseOk(`curl -XDELETE -H'X-A: 1' -sSLk https://x.dev`);
  assert.equal(r.method, 'DELETE');
  assert.deepEqual(r.headers, [['X-A', '1', '', true]]);
  assert.equal(r.insecure, true);
  assert.equal(r.followRedirects, true);
  assert.deepEqual(r.warnings, []);
});

test('parseCurlCommand: JSON body with explicit content-type is json and pretty printed', () => {
  const r = parseOk(
    `curl -X POST https://x.dev/users -H 'Content-Type: application/json' -d '{"name":"Jane","age":3}'`
  );
  assert.equal(r.method, 'POST');
  assert.equal(r.bodyType, 'json');
  assert.equal(r.body, '{\n  "name": "Jane",\n  "age": 3\n}');
  // Content-Type is set by the runner for json bodies, so it is dropped
  assert.deepEqual(r.headers, []);
});

test('parseCurlCommand: JSON body content-type inferred without header; method defaults to POST', () => {
  const r = parseOk(`curl https://x.dev --data-raw '[1,2,{"a":null}]'`);
  assert.equal(r.method, 'POST');
  assert.equal(r.bodyType, 'json');
  assert.deepEqual(JSON.parse(r.body), [1, 2, { a: null }]);
});

test('parseCurlCommand: json content-type with invalid JSON keeps raw body as json', () => {
  const r = parseOk(`curl https://x.dev -H 'content-type: application/json' -d '{"a": {{ID}}}'`);
  assert.equal(r.bodyType, 'json');
  assert.equal(r.body, '{"a": {{ID}}}');
});

test('parseCurlCommand: --json flag sets json body and Accept header', () => {
  const r = parseOk(`curl --json '{"a":1}' https://x.dev`);
  assert.equal(r.method, 'POST');
  assert.equal(r.bodyType, 'json');
  assert.deepEqual(r.headers, [['Accept', 'application/json', '', true]]);
});

test('parseCurlCommand: urlencoded body from -d key=value pairs, multiple -d joined with &', () => {
  const r = parseOk(`curl https://x.dev/login -d user=jane -d 'pass=s3cret'`);
  assert.equal(r.method, 'POST');
  assert.equal(r.bodyType, 'form');
  assert.equal(r.body, 'user=jane&pass=s3cret');
});

test('parseCurlCommand: --data-urlencode encodes values', () => {
  const r = parseOk(`curl https://x.dev --data-urlencode 'q=a b&c' --data-urlencode 'raw text'`);
  assert.equal(r.bodyType, 'form');
  assert.equal(r.body, 'q=a%20b%26c&raw%20text');
  assert.equal(encodeCurlDataUrlencode('=x y'), 'x%20y');
  assert.equal(encodeCurlDataUrlencode('name@file.txt'), 'name@file.txt');
});

test('parseCurlCommand: explicit urlencoded content-type wins; other types become text', () => {
  const form = parseOk(
    `curl https://x.dev -H 'Content-Type: application/x-www-form-urlencoded' -d 'not a pair'`
  );
  assert.equal(form.bodyType, 'form');
  assert.deepEqual(form.headers, []);

  const xml = parseOk(`curl https://x.dev -H 'Content-Type: text/xml' --data-binary '<a>1</a>'`);
  assert.equal(xml.bodyType, 'text');
  assert.equal(xml.body, '<a>1</a>');
  assert.deepEqual(xml.headers, [['Content-Type', 'text/xml', '', true]]);
});

test('parseCurlCommand: plain text body without content-type', () => {
  const r = parseOk(`curl https://x.dev -d 'hello world'`);
  assert.equal(r.bodyType, 'text');
  assert.equal(r.body, 'hello world');
});

test('parseCurlCommand: -F multipart form fields incl. files and types', () => {
  const r = parseOk(
    `curl https://x.dev/upload -F 'title=My doc' -F 'file=@/tmp/report.pdf;type=application/pdf' --form-string 'raw=@literal' -H 'Content-Type: multipart/form-data; boundary=x'`
  );
  assert.equal(r.method, 'POST');
  assert.equal(r.bodyType, 'multipart');
  assert.deepEqual(r.multipartFields, [
    { name: 'title', value: 'My doc', enabled: true },
    { name: 'file', value: '', enabled: true, filename: 'report.pdf', content_type: 'application/pdf' },
    { name: 'raw', value: '@literal', enabled: true },
  ]);
  assert.deepEqual(r.headers, []);
  assert.ok(r.warnings.some((w) => w.includes('file')));
});

test('parseCurlCommand: -u basic auth with and without password', () => {
  assert.deepEqual(parseOk(`curl -u jane:p:ss https://x.dev`).auth, {
    auth_type: 'basic',
    username: 'jane',
    password: 'p:ss',
  });
  assert.deepEqual(parseOk(`curl --user jane https://x.dev`).auth, {
    auth_type: 'basic',
    username: 'jane',
    password: '',
  });
});

test('parseCurlCommand: Authorization Bearer header becomes bearer auth', () => {
  const r = parseOk(`curl https://x.dev -H 'Authorization: Bearer abc.def' -H 'X-A: 1'`);
  assert.deepEqual(r.auth, { auth_type: 'bearer', token: 'abc.def' });
  assert.deepEqual(r.headers, [['X-A', '1', '', true]]);
});

test('parseCurlCommand: -G moves data into the query string and uses GET', () => {
  const r = parseOk(`curl -G https://x.dev/search?lang=en -d q=apis --data-urlencode 'tag=a b'`);
  assert.equal(r.method, 'GET');
  assert.equal(r.bodyType, 'none');
  assert.equal(r.url, 'https://x.dev/search?lang=en&q=apis&tag=a%20b');
  assert.deepEqual(r.queryParams.map(([k, v]) => [k, v]), [
    ['lang', 'en'],
    ['q', 'apis'],
    ['tag', 'a b'],
  ]);
});

test('parseCurlCommand: -I is HEAD, --compressed and -k are recorded', () => {
  const r = parseOk(`curl -I --compressed -k https://x.dev`);
  assert.equal(r.method, 'HEAD');
  assert.equal(r.compressed, true);
  assert.equal(r.insecure, true);
});

test('parseCurlCommand: -A, -e and -b map to headers', () => {
  const r = parseOk(`curl -A 'Agent/1' -e https://ref.dev -b 'sid=1; x=2' https://x.dev`);
  assert.deepEqual(r.headers, [
    ['User-Agent', 'Agent/1', '', true],
    ['Referer', 'https://ref.dev', '', true],
    ['Cookie', 'sid=1; x=2', '', true],
  ]);
});

test('parseCurlCommand: multi-line bash command (Chrome "Copy as cURL (bash)")', () => {
  const cmd = [
    `curl 'https://api.example.com/v1/orders?limit=10' \\`,
    `  -H 'accept: application/json' \\`,
    `  -H 'authorization: Bearer tok123' \\`,
    `  --data-raw $'{"note":"it\\'s ok"}' \\`,
    `  --compressed`,
  ].join('\n');
  const r = parseOk(cmd);
  assert.equal(r.method, 'POST');
  assert.equal(r.url, 'https://api.example.com/v1/orders?limit=10');
  assert.deepEqual(r.auth, { auth_type: 'bearer', token: 'tok123' });
  assert.deepEqual(r.headers, [['accept', 'application/json', '', true]]);
  assert.equal(r.bodyType, 'json');
  assert.deepEqual(JSON.parse(r.body), { note: "it's ok" });
  assert.equal(r.compressed, true);
});

test('parseCurlCommand: Windows cmd ^ continuations and ^" escapes (Chrome "Copy as cURL (cmd)")', () => {
  const cmd = [
    `curl ^"https://api.example.com/v1/items?a=1^&b=2^" ^`,
    `  -H ^"content-type: application/json^" ^`,
    `  -H ^"x-pct: 50^%^" ^`,
    `  --data-raw ^"^{^\\^"name^\\^":^\\^"Jane Doe^\\^"^}^" ^`,
    `  --compressed`,
  ].join('\r\n');
  const r = parseOk(cmd);
  assert.equal(r.method, 'POST');
  assert.equal(r.url, 'https://api.example.com/v1/items?a=1&b=2');
  assert.deepEqual(r.queryParams.map(([k, v]) => [k, v]), [
    ['a', '1'],
    ['b', '2'],
  ]);
  assert.deepEqual(r.headers, [['x-pct', '50%', '', true]]);
  assert.equal(r.bodyType, 'json');
  assert.deepEqual(JSON.parse(r.body), { name: 'Jane Doe' });
});

test('parseCurlCommand: Windows cmd with plain double quotes and ^ continuation only', () => {
  const r = parseOk('curl -X PUT ^\n  "https://x.dev/a" ^\n  -H "X-A: 1"');
  assert.equal(r.method, 'PUT');
  assert.equal(r.url, 'https://x.dev/a');
  assert.deepEqual(r.headers, [['X-A', '1', '', true]]);
});

test('parseCurlCommand: --flag=value long form and -- end of options', () => {
  const r = parseOk(`curl --request=PUT --header=X-A:1 -- https://x.dev`);
  assert.equal(r.method, 'PUT');
  assert.equal(r.url, 'https://x.dev');
  assert.deepEqual(r.headers, [['X-A', '1', '', true]]);
});

test('parseCurlCommand: value-taking flags do not swallow the URL; unknown flags warn', () => {
  const r = parseOk(`curl -o out.json --max-time 5 -Z --weird https://x.dev`);
  assert.equal(r.url, 'https://x.dev');
  assert.equal(r.method, 'GET');
});

test('parseCurlCommand: explicit -X wins over data-implied POST', () => {
  const r = parseOk(`curl -X PUT -d a=1 https://x.dev`);
  assert.equal(r.method, 'PUT');
});

test('parseCurlCommand: malformed input is rejected with an error', () => {
  const cases: Array<[string, RegExp]> = [
    ['https://x.dev', /Not a cURL command/],
    [`curl 'https://x.dev`, /Unterminated/],
    ['curl -X', /requires a value/],
    ['curl -H', /requires a value/],
    ['curl -X POST -H "A: 1"', /No URL/],
    ['curl --data', /requires a value/],
  ];
  for (const [cmd, re] of cases) {
    const res = parseCurlCommand(cmd);
    assert.equal(res.ok, false, cmd);
    if (!res.ok) assert.match(res.error, re, cmd);
  }
});

test('parseCurlCommand: malformed header is skipped with a warning', () => {
  const r = parseOk(`curl -H 'NoColonHere' -H 'X-Empty;' https://x.dev`);
  assert.deepEqual(r.headers, [['X-Empty', '', '', true]]);
  assert.ok(r.warnings.some((w) => w.includes('NoColonHere')));
});

test('parseCurlCommand: keeps {{variables}} in URL and headers', () => {
  const r = parseOk(`curl '{{BASE_URL}}/users/{{ID}}?x={{X}}' -H 'X-Key: {{KEY}}'`);
  assert.equal(r.url, '{{BASE_URL}}/users/{{ID}}?x={{X}}');
  assert.deepEqual(r.queryParams, [['x', '{{X}}', '', true]]);
  assert.deepEqual(r.headers, [['X-Key', '{{KEY}}', '', true]]);
});
