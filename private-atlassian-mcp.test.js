const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

function mockHttps() {
  const https = require('node:https');
  const { EventEmitter } = require('node:events');
  const { isDeepStrictEqual } = require('node:util');
  const ctvDescription = { type: 'doc', version: 1, content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Preconditions: Start the app.' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Steps: Open Search.' }] },
  ] };
  const legacyDescription = { type: 'doc', version: 1, content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Legacy description.' }] },
  ] };
  const updatedStandardDescription = { type: 'doc', version: 1, content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Updated standard description.' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Additional context.' }] },
  ] };
  let ctvStandardDescription = legacyDescription;
  let createdKey;
  let linked = false;
  let executionDefects = [{ id: 210, key: 'TST-10' }];
  let emptyExecutionDefects = [];
  const cycleFolders = [];

  https.request = (options, callback) => {
    const request = new EventEmitter();
    const chunks = [];
    request.write = (chunk) => chunks.push(Buffer.from(chunk));
    request.destroy = () => {};
    request.end = () => {
      const url = new URL(options.path, 'https://mock.invalid');
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
      let status = 200;
      let response;

      if (url.pathname.startsWith('/wiki/')) {
        const auth = 'Basic ' + Buffer.from('test@example.invalid:test-token').toString('base64');
        if (options.host !== 'cloud-cs.atlassian.net' || options.headers.Authorization !== auth) {
          status = 401;
          response = { error: 'Unexpected Confluence host or credentials' };
        } else if (options.method === 'GET' && url.pathname === '/wiki/rest/api/search') {
          const cql = url.searchParams.get('cql');
          const cursor = url.searchParams.get('cursor');
          if (cql === 'type = page AND (space = "DOC")' && url.searchParams.get('limit') === '1') {
            response = cursor === 'next+cursor'
              ? { results: [{ content: { id: '2', title: 'Second' } }], _links: {} }
              : { results: [{ content: { id: '1', title: 'First' } }],
                _links: { next: '/rest/api/search?cursor=next%2Bcursor' } };
          } else if (cql === 'type = page') {
            response = { results: [], _links: {} };
          } else if (cql === 'type = page AND (bad-link)') {
            response = { results: [], _links: { next: '/rest/api/search?limit=1' } };
          } else {
            status = 403;
            response = { error: 'Search forbidden' };
          }
        } else if (options.method === 'GET' && url.pathname === '/wiki/api/v2/pages/1') {
          response = url.searchParams.get('body-format') === 'storage'
            ? { id: '1', title: 'First', version: { number: 3 },
              body: { storage: { value: '<p>Original</p>', representation: 'storage' } } }
            : null;
        } else if (options.method === 'POST' && url.pathname.startsWith('/wiki/api/v2/')) {
          const targets = {
            '/wiki/api/v2/pages': [
              { spaceId: '10', parentId: '1', title: 'New', status: 'current',
                body: { representation: 'storage', value: '<p>New</p>' } },
              { spaceId: '10', parentId: '1', title: 'Live', status: 'current',
                body: { representation: 'storage', value: '<p>Live</p>' }, subtype: 'live' },
            ],
            '/wiki/api/v2/blogposts': [
              { spaceId: '10', title: 'Blog', status: 'current',
                body: { representation: 'storage', value: '<p>Blog</p>' } },
            ],
            '/wiki/api/v2/whiteboards': [
              { spaceId: '10', parentId: '1', title: 'Board', templateKey: '2x2-prioritization', locale: 'de-DE' },
            ],
            '/wiki/api/v2/databases': [{ spaceId: '10', parentId: '1', title: 'Database' }],
            '/wiki/api/v2/folders': [{ spaceId: '10', parentId: '1', title: 'Folder' }],
            '/wiki/api/v2/embeds': [
              { spaceId: '10', parentId: '1', title: 'Link', embedUrl: 'https://example.invalid/page' },
            ],
          };
          if (body.title === 'Forbidden') {
            status = 403;
            response = { error: 'Creation forbidden' };
          } else if ((targets[url.pathname] || []).some((expected) => JSON.stringify(body) === JSON.stringify(expected))) {
            response = { id: '2', ...body, version: { number: 1 } };
          } else {
            status = 400;
            response = { error: 'Unexpected create payload' };
          }
        } else if (options.method === 'PUT' && url.pathname === '/wiki/api/v2/pages/1') {
          if (body.version?.number !== 4) {
            status = 409;
            response = { error: 'Version conflict' };
          } else if (JSON.stringify(body) === JSON.stringify({
            id: '1', status: 'current', title: 'Updated',
            body: { representation: 'storage', value: '<p>Updated</p>' },
            version: { number: 4, message: 'Update' },
          })) {
            response = { ...body };
          } else {
            status = 400;
            response = { error: 'Unexpected update payload' };
          }
        } else {
          status = 404;
          response = { error: 'Page not found' };
        }
      } else if (options.method === 'GET' && url.pathname === '/rest/api/3/search/jql') {
        const jql = url.searchParams.get('jql');
        if (url.searchParams.get('fields') === 'summary,issuetype,status,labels') {
          if (jql === 'project = "TST" AND (labels = "alpha" AND labels = "beta") ORDER BY key ASC') {
            response = url.searchParams.get('nextPageToken') === 'page-2'
              ? { issues: [{ key: 'TST-3', id: '201', fields: {
                summary: 'Story', issuetype: { name: 'Story' }, status: { name: 'Done' }, labels: ['alpha', 'beta'],
              } }] }
              : { issues: [{ key: 'TST-2', id: '200', fields: {
                summary: 'Search', issuetype: { name: 'Test' }, status: { name: 'Open' }, labels: ['alpha', 'beta'],
              } }], nextPageToken: 'page-2' };
          } else if (jql === '(labels = "alpha" OR labels = "quote\\"slash\\\\") ORDER BY key ASC') {
            response = { issues: [] };
          } else if (jql === '(labels = "error") ORDER BY key ASC') {
            status = 403;
            response = { error: 'Search forbidden' };
          } else if (jql === 'creator = "712020:sample-account" ORDER BY key ASC') {
            response = { issues: [] };
          } else if (jql === 'creator = currentUser() ORDER BY key ASC') {
            response = { issues: [] };
          } else if (jql === 'project = "TST" AND issuetype = "Bug" ORDER BY key ASC') {
            response = url.searchParams.get('nextPageToken') === 'bugs-2'
              ? { issues: [{ key: 'TST-10', id: '210', fields: {
                summary: 'Other bug', issuetype: { name: 'Bug' }, status: { name: 'Done' }, labels: [],
              } }] }
              : { issues: [{ key: 'TST-9', id: '209', fields: {
                summary: 'Broken search', issuetype: { name: 'Bug' }, status: { name: 'Open' }, labels: ['search'],
              } }], nextPageToken: 'bugs-2' };
          } else if (jql === 'creator = currentUser() AND issuetype = "Test" AND (labels = "multiview") ORDER BY key ASC') {
            response = { issues: [{
              key: 'TST-4',
              id: '202',
              fields: { summary: 'Multiview', issuetype: { name: 'Test' }, status: { name: 'Open' }, labels: ['multiview', 'Manual'] },
            }] };
          } else if (
            jql === 'project = "TST" AND creator = "712020:sample-account" AND issuetype = "Test" AND (labels = "multiview" OR labels = "smoke") ORDER BY key ASC'
          ) {
            response = { issues: [{
              key: 'TST-4',
              id: '202',
              fields: { summary: 'Multiview', issuetype: { name: 'Test' }, status: { name: 'Open' }, labels: ['multiview', 'Manual'] },
            }] };
          } else {
            status = 400;
            response = { error: `Unexpected issue search: ${jql}` };
          }
        } else {
          response = {
            issues: [{
              key: 'TST-2',
              id: '200',
              fields: { summary: 'Search', issuetype: { name: 'Test' }, status: { name: 'Open' } },
            }],
          };
        }
      } else if (options.method === 'GET' && url.pathname === '/rest/api/3/issue/STY-1') {
        response = { fields: { issuetype: { name: 'Story' }, project: { key: 'STY' } } };
      } else if (options.method === 'GET' && /^\/rest\/api\/3\/issue\/CTV-[78]$/.test(url.pathname)) {
        const key = url.pathname.split('/').pop();
        const fields = {
          issuetype: { name: 'Bug' }, project: { key: 'CTV' },
          description: key === 'CTV-8' ? ctvStandardDescription : legacyDescription,
          ...(key === 'CTV-8' ? {
            customfield_14161: ctvDescription,
            customfield_14041: { id: '15772', value: 'Significant Impact' },
            customfield_14079: { id: '15604', value: 'Customer Lab' },
          } : {}),
        };
        const requestedFields = url.searchParams.get('fields').split(',');
        response = { key, id: '308', fields: Object.fromEntries(
          Object.entries(fields).filter(([field]) => requestedFields.includes(field))
        ) };
      } else if (options.method === 'GET' && /^\/rest\/api\/3\/issue\/TST-(9|11)$/.test(url.pathname)) {
        response = { key: 'TST-9', id: '209', fields: {
          issuetype: { name: url.pathname.endsWith('11') ? 'Story' : 'Bug' },
          project: { key: 'TST' },
          summary: 'Broken search', description: { type: 'doc', version: 1, content: [
            { type: 'paragraph', content: [{ type: 'text', text: 'Search fails' }] },
          ] }, status: { name: 'Open' }, priority: { name: 'High' },
          assignee: { accountId: 'account-1', displayName: 'Tester' }, labels: ['search'],
          ...(url.searchParams.get('fields')?.split(',').includes('versions') ? {
            versions: [{ id: '301', name: '1.0', released: true }],
          } : {}),
          created: '2026-01-01', updated: '2026-01-02',
        } };
      } else if (options.method === 'GET' && url.pathname === '/rest/api/2/project/TST/versions') {
        response = [
          { id: '301', name: '1.0', released: true, archived: false },
          { id: '302', name: '1.1', released: false, archived: false },
        ];
      } else if (options.method === 'GET' && /^\/rest\/api\/2\/project\/(STY|TST)$/.test(url.pathname)) {
        response = { id: '100' };
      } else if (options.method === 'POST' && url.pathname === '/rest/api/3/issue') {
        if (body.fields.project.key === 'CTV' && body.fields.issuetype.name === 'Bug') {
          const baseFields = {
            project: { key: 'CTV' }, issuetype: { name: 'Bug' }, summary: 'Search fails',
            customfield_14161: ctvDescription, versions: [{ id: '301' }],
          };
          if (isDeepStrictEqual(body.fields, baseFields) || isDeepStrictEqual(body.fields, {
            ...baseFields, customfield_14041: { id: '15772' }, customfield_14079: { id: '15604' },
          })) {
            response = { key: 'CTV-8', id: '308' };
          } else {
            status = 400;
            response = { error: 'Unexpected CTV Bug create payload' };
          }
        } else if (body.fields.issuetype.name === 'Bug') {
          if (body.fields.summary === 'Missing ID') {
            response = { key: 'TST-9' };
          } else if (JSON.stringify(body.fields) === JSON.stringify({
            project: { key: 'TST' }, issuetype: { name: 'Bug' }, summary: 'Broken search',
            description: { type: 'doc', version: 1, content: [
              { type: 'paragraph', content: [{ type: 'text', text: 'Steps' }] },
              { type: 'paragraph', content: [{ type: 'text', text: 'Actual result' }] },
            ] }, priority: { name: 'High' }, assignee: { accountId: 'account-1' }, labels: ['search'],
            versions: [{ id: '301' }, { id: '302' }],
          })) {
            response = { key: 'TST-9', id: '209' };
          } else if (body.fields.summary === 'Forbidden') {
            status = 403;
            response = { error: 'Creation forbidden' };
          } else {
            status = 400;
            response = { error: 'Unexpected Bug create payload' };
          }
        } else {
          createdKey = `${body.fields.project.key}-2`;
          response = { key: createdKey, id: '200' };
        }
      } else if (options.method === 'POST' && url.pathname === '/rest/api/3/issueLink') {
        if (body.inwardIssue.key !== createdKey || body.outwardIssue.key !== 'STY-1') {
          status = 400;
          response = { error: 'Unexpected link' };
        } else {
          linked = true;
          response = {};
        }
      } else if (options.method === 'PUT' && url.pathname === '/rest/api/3/issue/CTV-8') {
        const validUpdates = [
          { fields: { customfield_14041: { id: '15774' } } },
          { fields: { customfield_14161: ctvDescription, customfield_14079: { id: '15605' } } },
          { fields: { description: updatedStandardDescription } },
          { fields: { customfield_14161: ctvDescription, description: updatedStandardDescription } },
        ];
        if (validUpdates.some((expected) => isDeepStrictEqual(body, expected))) {
          if (body.fields.description !== undefined) ctvStandardDescription = body.fields.description;
          status = 204;
          response = '';
        } else {
          status = 400;
          response = { error: 'Unexpected CTV Bug update payload' };
        }
      } else if (options.method === 'PUT' && url.pathname === '/rest/api/3/issue/TST-9') {
        const validUpdates = [
          { fields: { summary: 'Only summary' } },
          { fields: { description: updatedStandardDescription } },
          { fields: { versions: [{ id: '302' }] } },
          { fields: { versions: [] } },
          { fields: {
            summary: 'Fixed summary', description: { type: 'doc', version: 1, content: [
              { type: 'paragraph', content: [{ type: 'text', text: 'New description' }] },
            ] }, priority: { name: 'Low' }, assignee: null, labels: [],
          } },
        ];
        if (validUpdates.some((expected) => JSON.stringify(body) === JSON.stringify(expected))) {
          status = 204;
          response = '';
        } else {
          status = 400;
          response = { error: 'Unexpected Bug update payload' };
        }
      } else if (options.method === 'GET' && /^\/rest\/api\/2\/issue\/TST-(2|9|11)$/.test(url.pathname)) {
        response = { id: url.pathname.endsWith('2') ? '200' : '209', fields: {
          issuetype: { name: url.pathname.endsWith('11') ? 'Story' : url.pathname.endsWith('2') ? 'Test' : 'Bug' },
          status: { name: 'Open' }, project: { id: '100' },
        } };
      } else if (options.method === 'GET' && /^\/rest\/api\/2\/issue\/TST-(2|9)\/transitions$/.test(url.pathname)) {
        response = { transitions: [{ id: '31', to: { name: 'In Progress' } }] };
      } else if (options.method === 'POST' && /^\/rest\/api\/2\/issue\/TST-(2|9)\/transitions$/.test(url.pathname)) {
        if (body.transition?.id === '31') {
          status = 204;
          response = '';
        } else {
          status = 400;
          response = { error: 'Unexpected transition' };
        }
      } else if (options.method === 'PUT' && url.pathname === '/rest/api/3/issue/TST-2') {
        const validUpdates = [
          { update: { labels: [{ add: 'new' }, { add: 'second' }] } },
          { update: { labels: [{ remove: 'old' }] } },
          { update: { labels: [{ set: ['replacement'] }] } },
          { update: { labels: [{ set: [] }] } },
        ];
        if (validUpdates.some((expected) => JSON.stringify(expected) === JSON.stringify(body))) {
          status = 204;
          response = '';
        } else {
          status = 400;
          response = { error: 'Unexpected labels update' };
        }
      } else if (options.method === 'PUT' && url.pathname === '/rest/api/3/issue/TST-404') {
        status = 404;
        response = { error: 'Issue not found' };
      } else if (
        options.method === 'GET' &&
        /^\/connect\/public\/rest\/api\/1\.0\/execution\/exec-(1|empty|mismatch|invalid|unverified)$/.test(url.pathname)
      ) {
        const id = url.pathname.split('/').pop();
        if (url.searchParams.get('issueId') !== '200' || url.searchParams.get('projectId') !== '100') {
          status = 400;
          response = { error: 'Unexpected execution query' };
        } else {
          response = { execution: { execution: {
            id, issueId: id === 'exec-mismatch' ? 201 : 200, projectId: 100,
            cycleId: 'cycle-1', versionId: 301,
            defects: id === 'exec-invalid' ? null : id === 'exec-empty' ? emptyExecutionDefects : executionDefects,
          } } };
        }
      } else if (
        options.method === 'PUT' &&
        /^\/connect\/public\/rest\/api\/1\.0\/execution\/exec-(1|empty|unverified)$/.test(url.pathname)
      ) {
        const id = url.pathname.split('/').pop();
        if (!isDeepStrictEqual(body, {
          cycleId: 'cycle-1', projectId: 100, versionId: 301, issueId: 200, id,
          defects: id === 'exec-empty' ? [209] : [210, 209],
        })) {
          status = 400;
          response = { error: 'Unexpected execution defect update' };
        } else {
          if (id === 'exec-1') executionDefects = [{ id: 210, key: 'TST-10' }, { id: 209, key: 'TST-9' }];
          if (id === 'exec-empty') emptyExecutionDefects = [{ id: 209, key: 'TST-9' }];
          response = {};
        }
      } else if (
        options.method === 'GET' &&
        url.pathname === '/connect/public/rest/api/1.0/cycles/search'
      ) {
        if (url.searchParams.get('projectId') !== '100' || url.searchParams.get('versionId') !== '301') {
          status = 400;
          response = { error: 'Unexpected cycle search' };
        } else {
          response = { 'cycle-1': { id: 'cycle-1', name: 'DVT' }, recordsCount: 1 };
        }
      } else if (
        options.method === 'GET' &&
        url.pathname === '/connect/public/rest/api/1.0/folders'
      ) {
        if (url.search !== '?cycleId=cycle-1&projectId=100&versionId=301') {
          status = 400;
          response = { error: 'Unexpected folder search' };
        } else {
          response = cycleFolders;
        }
      } else if (
        options.method === 'POST' &&
        url.pathname === '/connect/public/rest/api/3.0/folder'
      ) {
        const ids = { Smoke: 'folder-1', Partial: 'folder-fail', 'MCP-Test': 'folder-empty' };
        const expected = {
          name: body?.name,
          description: body?.name === 'Smoke' ? 'Smoke test folder' : '',
          projectId: 100,
          versionId: 301,
          cycleId: 'cycle-1',
          clearCustomFieldsFlag: true,
        };
        if (!body || options.headers['Content-Type'] !== 'application/json') {
          status = 400;
          response = { clientMessage: 'Json Object is required.', errorCode: 152 };
        } else if (
          options.host !== 'prod-api.zephyr4jiracloud.com' ||
          url.search || !isDeepStrictEqual(body, expected)
        ) {
          status = 400;
          response = { error: 'Unexpected folder request' };
        } else if (cycleFolders.some((folder) => folder.name.toLowerCase() === body.name.toLowerCase())) {
          status = 409;
          response = { error: 'Unexpected duplicate create request' };
        } else {
          if (Object.hasOwn(ids, body.name)) {
            cycleFolders.push({ id: ids[body.name], name: body.name });
          }
          response = { success: true };
        }
      } else if (
        options.method === 'POST' &&
        url.pathname === '/connect/public/rest/api/1.0/executions/add/cycle/cycle-1'
      ) {
        const folderId = body?.folderId === 'folder-fail' ? 'folder-fail' : 'folder-1';
        if (url.search || options.headers['Content-Type'] !== 'application/json' || !isDeepStrictEqual(body, {
          issues: ['TST-2'],
          versionId: 301,
          projectId: 100,
          method: '1',
          folderId,
        })) {
          status = 400;
          response = { error: 'Unexpected add-tests request' };
        } else if (folderId === 'folder-fail') {
          status = 500;
          response = { error: 'Execution creation failed' };
        } else {
          response = { message: 'Tests added' };
        }
      } else if (
        options.method === 'POST' &&
        url.pathname === '/connect/public/rest/api/1.0/teststep/200'
      ) {
        if (body.step !== 'Click' || body.data !== 'abc' || body.result !== 'Visible') {
          status = 400;
          response = { error: 'Unexpected step' };
        } else {
          response = { id: linked ? 'linked-step' : 'unlinked-step' };
        }
      } else {
        status = 404;
        response = { error: `Unexpected mock request: ${options.method} ${url.pathname}` };
      }

      const result = new EventEmitter();
      result.statusCode = status;
      callback(result);
      process.nextTick(() => {
        result.emit('data', JSON.stringify(response));
        result.emit('end');
      });
    };
    return request;
  };
}

const serverFile = path.resolve(process.env.MCP_TEST_SERVER_FILE ?? path.join(__dirname, 'private-atlassian-mcp.js'));
const { version: serverVersion } = require(path.join(path.dirname(serverFile), 'package.json'));
const serverScript = `(${mockHttps.toString()})(); require(${JSON.stringify(serverFile)});`;
const testEnv = {
  ...process.env,
  JIRA_EMAIL: 'test@example.invalid',
  JIRA_API_TOKEN: 'test-token',
  USER_ACCOUNT_ID: 'test-account',
  ZEPHYR_ACCESS_KEY: 'test-access',
  ZEPHYR_SECRET_KEY: 'test-secret',
};
delete testEnv.MCP_ENV_FILE;
const createArgs = {
  summary: '[Search] Verify results',
  description: 'Check the search result.',
  testSteps: [{ step: 'Click', data: 'abc', expectedResult: 'Visible' }],
};

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  return JSON.parse(result.content[0].text);
}

function checkCreateSchema(tools) {
  const tool = tools.find((entry) => entry.name === 'create_jira_zephyr_test_case');
  assert.ok(tool);
  const schema = tool.inputSchema;
  assert.deepEqual(schema.anyOf, [{ required: ['projectKey'] }, { required: ['storyKey'] }]);
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.testSteps.items.additionalProperties, false);
}

test('stdio registers tools, validates arguments, and preserves tool behavior', async () => {
  const client = new Client({ name: 'stdio-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['-e', serverScript],
    env: { ...testEnv, MCP_TRANSPORT: 'stdio' },
    stderr: 'inherit',
  });
  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion()?.name, 'private-atlassian-mcp');
    assert.equal(client.getServerVersion()?.version, serverVersion);
    const { tools } = await client.listTools();
    checkCreateSchema(tools);
    const status = tools.find((tool) => tool.name === 'update_zephyr_executions');
    assert.ok(status);
    assert.deepEqual(status.inputSchema.properties.status.enum, ['pass', 'fail', 'wip', 'blocked', 'unexecuted']);
    const folderTool = tools.find((tool) => tool.name === 'create_zephyr_cycle_folder_with_tests');
    assert.ok(folderTool);
    assert.equal(folderTool.inputSchema.properties.issueKeys.items.pattern, '^[A-Za-z][A-Za-z0-9_]*-\\d+$');

    for (const args of [
      { ...createArgs, projectKey: 'TST', extra: true },
      { ...createArgs, projectKey: 'TST', testSteps: [{ ...createArgs.testSteps[0], extra: true }] },
    ]) {
      const result = await client.callTool({ name: 'create_jira_zephyr_test_case', arguments: args });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /Input validation error.*[Uu]nrecognized/s);
    }

    const missingProject = await client.callTool({
      name: 'create_jira_zephyr_test_case',
      arguments: createArgs,
    });
    assert.equal(missingProject.isError, true);
    assert.match(missingProject.content[0].text, /projectKey is required when storyKey is not provided/);

    const uppercaseStatus = await client.callTool({
      name: 'update_zephyr_executions',
      arguments: { projectKey: 'TST', cycleName: '', issueKeys: [], status: 'PASS' },
    });
    assert.equal(uppercaseStatus.isError, true);
    assert.match(uppercaseStatus.content[0].text, /cycleName must be a non-empty string/);

    const issues = await call(client, 'query_jira_test_issues', { projectKey: 'TST', extra: true });
    assert.deepEqual(issues, [{
      issueKey: 'TST-2', issueId: '200', issueType: 'Test', summary: 'Search', status: 'Open',
    }]);

    const unlinked = await call(client, 'create_jira_zephyr_test_case', { ...createArgs, projectKey: 'TST' });
    assert.equal(unlinked.issueKey, 'TST-2');
    assert.equal(unlinked.storyLink, null);
    assert.equal(unlinked.zephyrTestDetails.steps[0].id, 'unlinked-step');
    assert.equal(unlinked.success, true);

    const linked = await call(client, 'create_jira_zephyr_test_case', { ...createArgs, storyKey: 'STY-1' });
    assert.equal(linked.issueKey, 'STY-2');
    assert.deepEqual(linked.storyLink, { success: true });
    assert.equal(linked.zephyrTestDetails.steps[0].id, 'linked-step');
    assert.equal(linked.success, true);

    const crossProject = await call(client, 'create_jira_zephyr_test_case', {
      ...createArgs, projectKey: 'TST', storyKey: 'STY-1',
    });
    assert.equal(crossProject.issueKey, 'TST-2');
    assert.equal(crossProject.success, true);
  } finally {
    await client.close();
  }
});

test('creates a folder in an existing Zephyr cycle with or without Jira Tests', async () => {
  const client = new Client({ name: 'cycle-folder-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['-e', serverScript],
    env: { ...testEnv, MCP_TRANSPORT: 'stdio' },
    stderr: 'inherit',
  });
  try {
    await client.connect(transport);
    const args = {
      projectKey: 'TST',
      versionId: '301',
      cycleName: 'DVT',
      folderName: 'Smoke',
      issueKeys: ['TST-2'],
      description: 'Smoke test folder',
    };
    const result = await call(client, 'create_zephyr_cycle_folder_with_tests', args);
    assert.deepEqual(result, {
      projectKey: 'TST',
      cycleName: 'DVT',
      cycleId: 'cycle-1',
      versionId: '301',
      folderName: 'Smoke',
      folderId: 'folder-1',
      issueKeys: ['TST-2'],
      success: true,
      zephyrResponse: { message: 'Tests added' },
    });

    const emptyFolder = {
      projectKey: 'TST',
      versionId: '301',
      cycleName: 'DVT',
      folderName: 'MCP-Test',
    };
    assert.deepEqual(await call(client, 'create_zephyr_cycle_folder_with_tests', emptyFolder), {
      ...emptyFolder,
      cycleId: 'cycle-1',
      folderId: 'folder-empty',
      issueKeys: [],
      success: true,
    });

    const existing = await client.callTool({
      name: 'create_zephyr_cycle_folder_with_tests',
      arguments: { ...emptyFolder, folderName: 'mcp-test' },
    });
    assert.equal(existing.isError, true);
    assert.match(existing.content[0].text, /already exists in cycle "DVT" \(folderId: folder-empty\)/);

    const unverified = await client.callTool({
      name: 'create_zephyr_cycle_folder_with_tests',
      arguments: { ...args, folderName: 'Unverified', description: undefined },
    });
    assert.equal(unverified.isError, true);
    assert.match(unverified.content[0].text, /may have been created, but its ID could not be verified/);

    const duplicate = await client.callTool({
      name: 'create_zephyr_cycle_folder_with_tests',
      arguments: { ...args, issueKeys: ['TST-2', 'TST-2'] },
    });
    assert.equal(duplicate.isError, true);
    assert.match(duplicate.content[0].text, /issueKeys must not contain duplicates/);

    const partial = await client.callTool({
      name: 'create_zephyr_cycle_folder_with_tests',
      arguments: { ...args, folderName: 'Partial', description: undefined },
    });
    assert.equal(partial.isError, true);
    assert.match(
      partial.content[0].text,
      /Folder "Partial" was created \(folderId: folder-fail\), but adding tests.*Execution creation failed/
    );
  } finally {
    await client.close();
  }
});

test('links a Bug to one execution while preserving existing defects', async () => {
  const client = new Client({ name: 'execution-bug-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['-e', serverScript],
    env: { ...testEnv, MCP_TRANSPORT: 'stdio' },
    stderr: 'inherit',
  });
  try {
    await client.connect(transport);
    const args = { issueKey: 'TST-2', executionId: 'exec-1', bugKey: 'TST-9' };
    const failedVerification = await client.callTool({
      name: 'link_zephyr_execution_bug', arguments: { ...args, executionId: 'exec-unverified' },
    });
    assert.equal(failedVerification.isError, true);
    assert.match(failedVerification.content[0].text, /could not be verified/);

    assert.deepEqual(await call(client, 'link_zephyr_execution_bug', args), {
      ...args, success: true, unchanged: false,
    });
    assert.deepEqual(await call(client, 'link_zephyr_execution_bug', args), {
      ...args, success: true, unchanged: true,
    });
    assert.deepEqual(await call(client, 'link_zephyr_execution_bug', { ...args, executionId: 'exec-empty' }), {
      ...args, executionId: 'exec-empty', success: true, unchanged: false,
    });
    for (const [changes, error] of [
      [{ executionId: 'exec-mismatch' }, /does not belong/],
      [{ executionId: 'exec-invalid' }, /response is invalid/],
      [{ bugKey: 'TST-11' }, /not "Bug"/],
      [{ executionId: '../invalid' }, /Input validation error/],
    ]) {
      const result = await client.callTool({
        name: 'link_zephyr_execution_bug', arguments: { ...args, ...changes },
      });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, error);
    }
  } finally {
    await client.close();
  }
});

test('Jira Bugs can be listed, read, created, edited, and transitioned', async () => {
  const client = new Client({ name: 'bug-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['-e', serverScript],
    env: { ...testEnv, MCP_TRANSPORT: 'stdio' },
    stderr: 'inherit',
  });
  try {
    await client.connect(transport);
    const tools = (await client.listTools()).tools;
    for (const name of ['query_jira_bugs', 'query_jira_bug', 'create_jira_bug', 'update_jira_bug', 'update_jira_bug_status']) {
      assert.ok(tools.find((tool) => tool.name === name), name);
    }
    assert.deepEqual((await call(client, 'query_jira_bugs', { projectKey: 'TST' })).map((issue) => issue.issueKey), ['TST-9', 'TST-10']);
    const bug = await call(client, 'query_jira_bug', { issueKey: 'TST-9' });
    assert.equal(bug.description, 'Search fails');
    assert.equal(bug.descriptionDocument.content[0].content[0].text, 'Search fails');
    assert.deepEqual(bug.assignee, { accountId: 'account-1', displayName: 'Tester' });
    assert.deepEqual(bug.affectedVersions, [{ id: '301', name: '1.0' }]);
    const versions = await call(client, 'query_jira_project_versions', { projectKey: 'TST' });
    assert.deepEqual(versions, [
      { id: '301', name: '1.0', released: true, archived: false },
      { id: '302', name: '1.1', released: false, archived: false },
    ]);
    assert.deepEqual(await call(client, 'create_jira_bug', {
      projectKey: 'TST', summary: 'Broken search', description: 'Steps\nActual result',
      priority: 'High', assigneeAccountId: 'account-1', labels: ['search'],
      affectedVersionIds: versions.map(({ id }) => id),
    }), { issueKey: 'TST-9', issueId: '209', projectKey: 'TST', success: true });
    assert.deepEqual(await call(client, 'update_jira_bug', {
      issueKey: 'TST-9', summary: 'Fixed summary', description: 'New description',
      priority: 'Low', assigneeAccountId: null, labels: [],
    }), { issueKey: 'TST-9', success: true });
    assert.deepEqual(await call(client, 'update_jira_bug', {
      issueKey: 'TST-9', summary: 'Only summary',
    }), { issueKey: 'TST-9', success: true });
    assert.deepEqual(await call(client, 'update_jira_bug', {
      issueKey: 'TST-9', standardDescription: 'Updated standard description.\nAdditional context.',
    }), { issueKey: 'TST-9', success: true });
    for (const affectedVersionIds of [['302'], []]) {
      assert.deepEqual(await call(client, 'update_jira_bug', {
        issueKey: 'TST-9', affectedVersionIds,
      }), { issueKey: 'TST-9', success: true });
    }
    assert.deepEqual(await call(client, 'update_jira_bug_status', {
      issueKey: 'TST-9', targetStatus: 'in progress',
    }), { issueKey: 'TST-9', fromStatus: 'Open', status: 'In Progress', success: true });
    assert.equal((await call(client, 'update_jira_bug_status', {
      issueKey: 'TST-9', targetStatus: 'open',
    })).unchanged, true);
    assert.deepEqual(await call(client, 'update_jira_test_status', {
      issueKeys: ['TST-2', 'TST-9'], targetStatus: 'In Progress',
    }), [
      { issueKey: 'TST-2', fromStatus: 'Open', status: 'In Progress', success: true },
      { issueKey: 'TST-9', success: false, error: 'Jira issue "TST-9" is type "Bug", not "Test"' },
    ]);

    for (const [name, args, message] of [
      ['query_jira_bug', { issueKey: 'TST-11' }, /not "Bug"/],
      ['update_jira_bug', { issueKey: 'TST-11', summary: 'Updated' }, /not "Bug"/],
      ['update_jira_bug_status', { issueKey: 'TST-11', targetStatus: 'Done' }, /not "Bug"/],
      ['update_jira_bug_status', { issueKey: 'TST-9', targetStatus: 'Done' }, /Available statuses: In Progress/],
      ['update_jira_bug', { issueKey: 'TST-9' }, /at least one Bug field/],
      ['update_jira_bug', { issueKey: 'TST-9', description: 'First', standardDescription: 'Second' }, /target the same Jira field/],
      ['update_jira_bug', { issueKey: 'TST-9', affectedVersionIds: ['1.1'] }, /validation/i],
      ['create_jira_bug', { projectKey: 'TST', summary: 'Missing ID', description: 'Text' }, /check Jira before retrying/],
      ['create_jira_bug', { projectKey: 'TST', summary: 'Forbidden', description: 'Text' }, /HTTP 403.*Creation forbidden/],
      ['create_jira_bug', { projectKey: 'TST', summary: '  ', description: 'Text' }, /validation/i],
      ['query_jira_bug', { issueKey: 'bad/key' }, /validation/i],
    ]) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true, name);
      assert.match(result.content[0].text, message);
    }
  } finally {
    await client.close();
  }
});

test('CTV Bug tools use CTV custom fields without changing other projects', async () => {
  const client = new Client({ name: 'ctv-bug-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['-e', serverScript],
    env: { ...testEnv, MCP_TRANSPORT: 'stdio' },
    stderr: 'inherit',
  });
  try {
    await client.connect(transport);
    const tools = (await client.listTools()).tools;
    const createTool = tools.find((tool) => tool.name === 'create_jira_bug');
    const updateTool = tools.find((tool) => tool.name === 'update_jira_bug');
    assert.ok(createTool);
    assert.ok(updateTool);
    assert.ok(updateTool.inputSchema.anyOf.some(({ required }) => required.includes('standardDescription')));
    for (const tool of [createTool, updateTool]) {
      assert.match(tool.inputSchema.properties.description.description, /Preconditions:/);
      assert.match(tool.inputSchema.properties.description.description, /Reproducibility \(e\.g\. 3\/5 attempts\):/);
      assert.match(tool.inputSchema.properties.description.description, /Expected results:/);
      assert.match(tool.inputSchema.properties.description.description, /Attachments\/evidence/);
    }
    const description = 'Preconditions: Start the app.\nSteps: Open Search.';
    const create = { projectKey: 'CTV', summary: 'Search fails', description, affectedVersionIds: ['301'] };
    for (const fields of [{}, { severity: 'Significant Impact', stageFound: 'Customer Lab' }]) {
      assert.deepEqual(await call(client, 'create_jira_bug', { ...create, ...fields }), {
        issueKey: 'CTV-8', issueId: '308', projectKey: 'CTV', success: true,
      });
    }

    const bug = await call(client, 'query_jira_bug', { issueKey: 'CTV-8' });
    assert.equal(bug.description, description);
    assert.equal(bug.descriptionDocument.content[1].content[0].text, 'Steps: Open Search.');
    assert.equal(bug.standardDescription, 'Legacy description.');
    assert.equal(bug.severity, 'Significant Impact');
    assert.equal(bug.stageFound, 'Customer Lab');
    const legacy = await call(client, 'query_jira_bug', { issueKey: 'CTV-7' });
    assert.equal(legacy.description, 'Legacy description.');

    const standardDescription = 'Updated standard description.\nAdditional context.';
    assert.deepEqual(await call(client, 'update_jira_bug', { issueKey: 'CTV-8', standardDescription }), {
      issueKey: 'CTV-8', success: true,
    });
    const updatedBug = await call(client, 'query_jira_bug', { issueKey: 'CTV-8' });
    assert.equal(updatedBug.description, description);
    assert.equal(updatedBug.standardDescription, standardDescription);
    assert.equal(updatedBug.standardDescriptionDocument.content[1].content[0].text, 'Additional context.');

    for (const fields of [
      { severity: 'Negligible Impact' },
      { description, stageFound: 'Production' },
      { description, standardDescription },
    ]) {
      assert.deepEqual(await call(client, 'update_jira_bug', { issueKey: 'CTV-8', ...fields }), {
        issueKey: 'CTV-8', success: true,
      });
    }

    for (const [name, args, message] of [
      ['create_jira_bug', { ...create, projectKey: 'TST', severity: 'Significant Impact' }, /only supported for CTV/],
      ['update_jira_bug', { issueKey: 'TST-9', stageFound: 'Production' }, /only supported for CTV/],
      ['update_jira_bug', { issueKey: 'CTV-8', stageFound: 'QA' }, /validation/i],
    ]) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true, name);
      assert.match(result.content[0].text, message);
    }
  } finally {
    await client.close();
  }
});

test('Jira label search matches all or any labels and paginates results', async () => {
  const client = new Client({ name: 'label-search-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['-e', serverScript],
    env: { ...testEnv, MCP_TRANSPORT: 'stdio' },
    stderr: 'inherit',
  });
  try {
    await client.connect(transport);
    assert.ok((await client.listTools()).tools.find((entry) => entry.name === 'query_jira_issues_by_labels'));
    assert.deepEqual(await call(client, 'query_jira_issues_by_labels', {
      labels: ['alpha', 'beta'], projectKey: 'TST',
    }), [
      { issueKey: 'TST-2', issueId: '200', issueType: 'Test', summary: 'Search', status: 'Open', labels: ['alpha', 'beta'] },
      { issueKey: 'TST-3', issueId: '201', issueType: 'Story', summary: 'Story', status: 'Done', labels: ['alpha', 'beta'] },
    ]);
    assert.deepEqual(await call(client, 'query_jira_issues_by_labels', {
      labels: ['alpha', 'quote"slash\\'], match: 'any',
    }), []);
    for (const args of [
      { labels: [] },
      { labels: ['bad label'] },
      { labels: ['alpha'], projectKey: 'TST" OR project = X' },
      { labels: ['alpha'], match: 'other' },
    ]) {
      const result = await client.callTool({ name: 'query_jira_issues_by_labels', arguments: args });
      assert.equal(result.isError, true);
    }
    const failed = await client.callTool({
      name: 'query_jira_issues_by_labels', arguments: { labels: ['error'] },
    });
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, /HTTP 403.*Search forbidden/);
  } finally {
    await client.close();
  }
});

test('Jira creator search defaults to the authenticated user and accepts an account ID', async () => {
  const client = new Client({ name: 'creator-search-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['-e', serverScript],
    env: { ...testEnv, MCP_TRANSPORT: 'stdio' },
    stderr: 'inherit',
  });
  try {
    await client.connect(transport);
    const name = 'query_jira_issues_by_creator';
    const creator = '712020:sample-account';
    assert.deepEqual(await call(client, name, {}), []);
    assert.deepEqual(await call(client, name, { creator: 'currentUser()' }), []);
    assert.deepEqual(await call(client, name, { issueType: 'Test', labels: ['multiview'] }), [{
      issueKey: 'TST-4', issueId: '202', issueType: 'Test', summary: 'Multiview', status: 'Open',
      labels: ['multiview', 'Manual'],
    }]);
    assert.deepEqual(await call(client, name, { creator }), []);
    assert.deepEqual(await call(client, name, {
      creator, projectKey: 'TST', issueType: 'Test', labels: ['multiview', 'smoke'], match: 'any',
    }), [{
      issueKey: 'TST-4', issueId: '202', issueType: 'Test', summary: 'Multiview', status: 'Open',
      labels: ['multiview', 'Manual'],
    }]);
    for (const args of [
      { creator: 'account" OR creator = currentUser()' },
      { creator: '' },
    ]) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /Input validation error/);
    }
  } finally {
    await client.close();
  }
});

test('Jira label tool supports explicit operations and surfaces errors', async () => {
  const client = new Client({ name: 'labels-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['-e', serverScript],
    env: { ...testEnv, MCP_TRANSPORT: 'stdio' },
    stderr: 'inherit',
  });
  try {
    await client.connect(transport);
    const tool = (await client.listTools()).tools.find((entry) => entry.name === 'update_jira_labels');
    assert.ok(tool);
    assert.deepEqual(tool.inputSchema.properties.operation.enum, ['add', 'remove', 'set']);

    for (const [operation, labels] of [
      ['add', ['new', 'second']],
      ['remove', ['old']],
      ['set', ['replacement']],
      ['set', []],
    ]) {
      assert.deepEqual(await call(client, 'update_jira_labels', {
        issueKey: 'TST-2', operation, labels,
      }), { issueKey: 'TST-2', operation, labels, success: true });
    }

    for (const args of [
      { issueKey: 'TST-2', operation: 'add', labels: [] },
      { issueKey: 'TST-2', operation: 'remove', labels: [] },
      { issueKey: 'TST-2', operation: 'add', labels: ['bad label'] },
      { issueKey: 'TST-2', operation: 'other', labels: ['new'] },
      { issueKey: 'not-an-issue', operation: 'set', labels: [] },
    ]) {
      const result = await client.callTool({ name: 'update_jira_labels', arguments: args });
      assert.equal(result.isError, true);
    }
    const failed = await client.callTool({
      name: 'update_jira_labels',
      arguments: { issueKey: 'TST-404', operation: 'add', labels: ['new'] },
    });
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, /HTTP 404.*Issue not found/);
  } finally {
    await client.close();
  }
});

test('Confluence tools search, read, create and version-check page updates', async () => {
  const client = new Client({ name: 'confluence-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['-e', serverScript],
    env: { ...testEnv, MCP_TRANSPORT: 'stdio' },
    stderr: 'inherit',
  });
  try {
    await client.connect(transport);
    const tools = (await client.listTools()).tools;
    for (const name of ['search_confluence_pages', 'get_confluence_page', 'create_confluence_page', 'update_confluence_page']) {
      assert.ok(tools.find((tool) => tool.name === name));
    }
    const first = await call(client, 'search_confluence_pages', { cql: 'space = "DOC"', limit: 1 });
    assert.equal(first.results[0].content.id, '1');
    assert.equal(first.nextCursor, 'next+cursor');
    const second = await call(client, 'search_confluence_pages', {
      cql: 'space = "DOC"', limit: 1, cursor: first.nextCursor,
    });
    assert.equal(second.results[0].content.id, '2');
    assert.equal(second.nextCursor, null);
    assert.deepEqual(await call(client, 'search_confluence_pages', {}), { results: [], nextCursor: null });
    const page = await call(client, 'get_confluence_page', { pageId: '1' });
    assert.equal(page.body.storage.value, '<p>Original</p>');
    assert.equal(page.version.number, 3);
    const created = await call(client, 'create_confluence_page', {
      spaceId: '10', parentId: '1', title: 'New', body: '<p>New</p>',
    });
    assert.equal(created.id, '2');
    assert.equal((await call(client, 'create_confluence_page', {
      type: 'page', spaceId: '10', parentId: '1', title: 'New', body: '<p>New</p>',
    })).id, '2');
    for (const [type, args] of [
      ['live_doc', { parentId: '1', title: 'Live', body: '<p>Live</p>' }],
      ['blog', { title: 'Blog', body: '<p>Blog</p>' }],
      ['whiteboard', { parentId: '1', title: 'Board', templateKey: '2x2-prioritization', locale: 'de-DE' }],
      ['database', { parentId: '1', title: 'Database' }],
      ['folder', { parentId: '1', title: 'Folder' }],
      ['smart_link', { parentId: '1', title: 'Link', embedUrl: 'https://example.invalid/page' }],
    ]) {
      assert.equal((await call(client, 'create_confluence_page', { type, spaceId: '10', ...args })).id, '2');
    }
    const update = { pageId: '1', title: 'Updated', body: '<p>Updated</p>', version: page.version.number, message: 'Update' };
    const updated = await call(client, 'update_confluence_page', update);
    assert.equal(updated.version.number, 4);
    for (const [name, args, expected] of [
      ['search_confluence_pages', { cql: 'forbidden' }, /HTTP 403.*Search forbidden/],
      ['search_confluence_pages', { cql: 'bad-link' }, /next link did not contain a cursor/],
      ['get_confluence_page', { pageId: '404' }, /HTTP 404.*Page not found/],
      ['update_confluence_page', { ...update, version: 2 }, /HTTP 409.*Version conflict/],
      ['get_confluence_page', { pageId: '../1' }, /Input validation error/],
      ['search_confluence_pages', { limit: 101 }, /Input validation error/],
      ['update_confluence_page', { ...update, version: 0 }, /Input validation error/],
      ['create_confluence_page', { spaceId: '10', title: 'Missing body' }, /body is required/],
      ['create_confluence_page', { type: 'blog', spaceId: '10', title: 'Blog', body: '', parentId: '1' }, /parentId is not supported/],
      ['create_confluence_page', { type: 'database', spaceId: '10', title: 'Database', body: '' }, /body is not supported/],
      ['create_confluence_page', { type: 'smart_link', spaceId: '10', title: 'Link' }, /embedUrl is required/],
      ['create_confluence_page', { type: 'smart_link', spaceId: '10', title: 'Link', embedUrl: 'not-a-url' }, /Input validation error/],
      ['create_confluence_page', { type: 'folder', spaceId: '10', title: 'Folder', templateKey: 'template' }, /only supported for whiteboard/],
      ['create_confluence_page', { type: 'slides', spaceId: '10', title: 'Slides' }, /Input validation error/],
      ['create_confluence_page', { type: 'folder', spaceId: '10', title: 'Forbidden' }, /HTTP 403.*Creation forbidden/],
    ]) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, expected);
    }
  } finally {
    await client.close();
  }
});

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function waitForHealth(port, child, getStderr) {
  const deadline = Date.now() + 10000;
  let lastError;
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    if (getStderr().includes(`HTTP MCP server listening on http://127.0.0.1:${port}/mcp`)) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`);
        if (response.ok) return;
        lastError = new Error(`Health check returned HTTP ${response.status}`);
      } catch (error) {
        lastError = error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`HTTP server failed to start: ${lastError?.message || getStderr().trim() || `exit ${child.exitCode}, signal ${child.signalCode}`}`);
}

test('reports a missing explicitly configured .env file', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'private-atlassian-mcp-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [serverFile], {
    env: { ...testEnv, MCP_TRANSPORT: 'stdio', MCP_ENV_FILE: path.join(directory, 'missing.env') },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /ENOENT.*missing\.env/);
});

test('managed configuration starts without loading an env file', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'private-atlassian-mcp-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const client = new Client({ name: 'managed-config-test', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [serverFile],
      env: {
        ...testEnv,
        MCP_TRANSPORT: 'stdio',
        MCP_ENV_FILE: path.join(directory, 'missing.env'),
        MCP_DISABLE_ENV_FILE: '1',
      },
    }));
    assert.equal(client.getServerVersion()?.name, 'private-atlassian-mcp');
  } finally {
    await client.close();
  }
});

test('HTTP transport reads an external .env and preserves tool behavior', async (t) => {
  const port = await availablePort();
  const token = 'test-token-with-at-least-thirty-two-bytes';
  const directory = await mkdtemp(path.join(os.tmpdir(), 'private-atlassian-mcp-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const envFile = path.join(directory, 'MCP config.env');
  await writeFile(envFile, `MCP_HTTP_TOKEN=${token}\nMCP_HTTP_PORT=invalid\n`);
  const env = { ...testEnv, MCP_ENV_FILE: envFile, MCP_TRANSPORT: 'http', MCP_HTTP_PORT: String(port) };
  delete env.MCP_HTTP_TOKEN;

  const child = spawn(process.execPath, ['-e', serverScript], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exit = once(child, 'exit');
  const client = new Client({ name: 'http-test', version: '1.0.0' });
  try {
    await waitForHealth(port, child, () => stderr);
    const endpoint = `http://127.0.0.1:${port}/mcp`;
    assert.equal((await fetch(endpoint, { method: 'POST' })).status, 401);
    const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    await client.connect(transport);
    checkCreateSchema((await client.listTools()).tools);
    const invalid = await client.callTool({
      name: 'create_jira_zephyr_test_case',
      arguments: { ...createArgs, projectKey: 'TST', extra: true },
    });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /Input validation error.*[Uu]nrecognized/s);
    const issues = await call(client, 'query_jira_test_issues', { projectKey: 'TST' });
    assert.equal(issues[0].issueKey, 'TST-2');
  } finally {
    try {
      await client.close();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exit;
    }
  }
});
