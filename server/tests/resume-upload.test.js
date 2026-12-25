const test = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = 'test';
process.env.JOBTRACK_DB_PATH = ':memory:';
process.env.JOBTRACK_LOG_LEVEL = 'error';

// jszip is a dependency of mammoth, so resolve it from there.
const JSZip = require(require.resolve('jszip', { paths: [require.resolve('mammoth')] }));
const { app, startServer, stopServer } = require('../src/index');

const UPLOAD_PATH = '/api/resume-curator/resumes/upload';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

async function buildDocx(text) {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      `<Override PartName="/word/document.xml" ContentType="${DOCX_MIME}.main+xml"/></Types>`
  );
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="r1" Target="word/document.xml" ' +
      'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"/></Relationships>'
  );
  zip.file(
    'word/document.xml',
    '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      `<w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function createClient(baseUrl) {
  const cookies = new Map();
  let csrfToken = '';

  const send = async (pathname, { method = 'GET', headers = {}, body } = {}) => {
    const res = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers: { ...headers, Cookie: [...cookies.values()].join('; '), 'X-CSRF-Token': csrfToken },
      body
    });
    for (const entry of res.headers.getSetCookie()) {
      const value = entry.split(';')[0];
      cookies.set(value.split('=')[0], value);
    }
    return res;
  };
  const refreshCsrf = async () => {
    csrfToken = (await (await send('/api/auth/csrf')).json()).csrfToken;
  };

  await refreshCsrf();
  const signup = await send('/api/auth/signup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Test User', email: 'upload@test.com', password: 'longpassword12' })
  });
  assert.equal(signup.ok, true);
  await refreshCsrf();

  return {
    upload: (form) => send(UPLOAD_PATH, { method: 'POST', body: form }),
    listResumes: async () => (await (await send('/api/resume-curator/resumes')).json()).resumes
  };
}

function resumeForm(content, fields = {}) {
  const form = new FormData();
  form.append('file', new Blob([content], { type: DOCX_MIME }), 'resume.docx');
  for (const [name, value] of Object.entries(fields)) {
    form.append(name, value);
  }
  return form;
}

test('resume upload', async (t) => {
  const server = await startServer(0, { log: false, host: '127.0.0.1' });
  t.after(() => stopServer());
  const client = await createClient(`http://127.0.0.1:${server.address().port}`);
  const docx = await buildDocx('Engineer with React and Node experience. '.repeat(10));

  await t.test('stores a DOCX with its form fields', async () => {
    const res = await client.upload(resumeForm(docx, { name: 'My CV', setDefault: 'true' }));
    assert.equal(res.status, 200);
    const { resume, extractedPreview } = await res.json();
    assert.equal(resume.name, 'My CV');
    assert.equal(resume.extraction_method, 'mammoth');
    assert.match(extractedPreview, /^Engineer with React and Node experience\./);
    assert.equal((await client.listResumes()).length, 1);
  });

  await t.test('rejects a file over the size limit', async () => {
    const res = await client.upload(resumeForm(Buffer.alloc(5 * 1024 * 1024 + 1, 'a')));
    assert.equal(res.ok, false);
    assert.equal((await client.listResumes()).length, 1);
  });

  await t.test('refuses cleanly on Postgres, where these routes would crash the server', async () => {
    const { db } = app.locals;
    app.locals.db = { isAsync: true };
    try {
      assert.equal((await client.upload(resumeForm(docx))).status, 503);
    } finally {
      app.locals.db = db;
    }
  });

  await t.test('rejects bracketed field names', async () => {
    // Kept to a small index: a huge one would hang the test run if the limit were ever removed.
    for (const name of ['meta[5]', 'meta[a][b]', 'meta[]']) {
      const res = await client.upload(resumeForm(docx, { [name]: 'x' }));
      assert.equal(res.ok, false, name);
    }
    assert.equal((await client.listResumes()).length, 1);
  });
});
