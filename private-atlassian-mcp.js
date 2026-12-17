#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const jwt = require('@atlassian/atlassian-jwt');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');
const { version } = require('./package.json');

const JIRA_HOST = 'cloud-cs.atlassian.net';
const ZEPHYR_HOST = 'prod-api.zephyr4jiracloud.com';
const ZEPHYR_BASE_PATH = '/connect/public/rest/api/1.0';

const ENV_FILE_PATH = path.join(__dirname, '.env');

const STATUS_MAP = {
  pass: 1,
  fail: 2,
  wip: 3,
  blocked: 4,
  unexecuted: -1,
};

const CTV_BUG_FIELDS = {
  description: 'customfield_14161',
  severity: 'customfield_14041',
  stageFound: 'customfield_14079',
};
const CTV_BUG_DESCRIPTION_TEMPLATE = [
  'Preconditions:',
  '- Set-up (platform/device/model, clients/sessions):',
  '- Software versions:',
  '- Configuration (non-default):',
  '- Tools or webpages:',
  'Steps to reproduce:',
  '1.',
  'Reproducibility (e.g. 3/5 attempts):',
  'Expected results:',
  'Actual results (observations, relevant timestamps):',
  'Notes (impact or other useful observations):',
  'Reproduced in previous component/version:',
  'Core file location:',
  'Attachments/evidence (logs, traces, screenshots, configuration):',
].join('\n');
const CTV_SEVERITY_IDS = {
  'Critical Impact/System Down': '15771',
  'Significant Impact': '15772',
  'Normal/Minor Impact': '15773',
  'Negligible Impact': '15774',
};
const CTV_STAGE_IDS = {
  Development: '15603',
  'Customer Lab': '15604',
  Production: '15605',
};

function getEnv() {
  const env = { ...process.env };
  if (env.MCP_DISABLE_ENV_FILE === '1') return env;
  const envFile = env.MCP_ENV_FILE || ENV_FILE_PATH;
  if (env.MCP_ENV_FILE || fs.existsSync(envFile)) {
    const lines = fs.readFileSync(envFile, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const m = line.match(/^([A-Za-z0-9_]+)\s*=\s*(.*)$/);
      if (m && !env[m[1]]) env[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, '');
    }
  }
  return env;
}

function httpsRequest(host, pathStr, method = 'GET', headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = https.request(
      {
        host,
        port: 443,
        path: pathStr,
        method,
        headers: {
          Accept: 'application/json',
          ...headers,
          ...(payload
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              }
            : {}),
        },
        timeout: 25000,
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode, body: data });
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`Request to ${host}${pathStr} timed out`));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function assertSuccessfulResponse(response, service, pathStr) {
  if (response.status >= 200 && response.status < 300) return response;
  const details =
    typeof response.body === 'string' ? response.body : JSON.stringify(response.body);
  throw new Error(
    `${service} request ${pathStr} failed with HTTP ${response.status}: ${details.slice(0, 500)}`
  );
}

async function atlassianRequest(env, service, pathStr, method = 'GET', body = null) {
  if (!env.JIRA_EMAIL || !env.JIRA_API_TOKEN) {
    throw new Error('Missing JIRA_EMAIL or JIRA_API_TOKEN configuration');
  }
  const auth = 'Basic ' + Buffer.from(`${env.JIRA_EMAIL}:${env.JIRA_API_TOKEN}`).toString('base64');
  const response = await httpsRequest(JIRA_HOST, pathStr, method, { Authorization: auth }, body);
  return assertSuccessfulResponse(response, service, pathStr);
}

async function jiraRequest(env, pathStr, method = 'GET', body = null) {
  return atlassianRequest(env, 'Jira', pathStr, method, body);
}

async function confluenceRequest(pathStr, method = 'GET', body = null) {
  return atlassianRequest(getEnv(), 'Confluence', pathStr, method, body);
}

async function searchConfluencePages({ cql, cursor, limit = 25 }) {
  const query = new URLSearchParams({
    cql: cql ? `type = page AND (${cql})` : 'type = page',
    limit: String(limit),
  });
  if (cursor) query.set('cursor', cursor);
  const response = await confluenceRequest(`/wiki/rest/api/search?${query}`);
  if (!Array.isArray(response.body?.results)) {
    throw new Error('Confluence search response did not contain a results array');
  }
  const next = response.body._links?.next;
  let nextCursor = null;
  if (next) {
    nextCursor = new URL(next, `https://${JIRA_HOST}/wiki`).searchParams.get('cursor');
    if (!nextCursor) throw new Error('Confluence search next link did not contain a cursor');
  }
  return { results: response.body.results, nextCursor };
}

async function getConfluencePage(pageId) {
  const response = await confluenceRequest(`/wiki/api/v2/pages/${pageId}?body-format=storage`);
  return response.body;
}

async function createConfluencePage({ type = 'page', spaceId, parentId, title, body, embedUrl, templateKey, locale }) {
  const paths = {
    page: 'pages',
    live_doc: 'pages',
    whiteboard: 'whiteboards',
    database: 'databases',
    blog: 'blogposts',
    smart_link: 'embeds',
    folder: 'folders',
  };
  const payload = {
    spaceId,
    ...(parentId !== undefined ? { parentId } : {}),
    title,
    ...(['page', 'live_doc', 'blog'].includes(type) ? {
      status: 'current',
      body: { representation: 'storage', value: body },
    } : {}),
    ...(type === 'live_doc' ? { subtype: 'live' } : {}),
    ...(embedUrl !== undefined ? { embedUrl } : {}),
    ...(templateKey !== undefined ? { templateKey } : {}),
    ...(locale !== undefined ? { locale } : {}),
  };
  const response = await confluenceRequest(`/wiki/api/v2/${paths[type]}`, 'POST', payload);
  return response.body;
}

async function updateConfluencePage({ pageId, title, body, version, message }) {
  const response = await confluenceRequest(`/wiki/api/v2/pages/${pageId}`, 'PUT', {
    id: pageId,
    status: 'current',
    title,
    body: { representation: 'storage', value: body },
    version: { number: version + 1, ...(message !== undefined ? { message } : {}) },
  });
  return response.body;
}

async function zephyrRequest(env, subPath, method = 'GET', body = null) {
  return zephyrRequestWithPath(
    env,
    `${ZEPHYR_BASE_PATH}${subPath}`,
    method,
    body
  );
}

async function zephyrRequestAtVersion(env, apiVersion, subPath, method = 'GET', body = null) {
  return zephyrRequestWithPath(
    env,
    `/connect/public/rest/api/${apiVersion}${subPath}`,
    method,
    body
  );
}

async function zephyrRequestWithPath(env, fullPath, method, body) {
  if (!env.USER_ACCOUNT_ID || !env.ZEPHYR_ACCESS_KEY || !env.ZEPHYR_SECRET_KEY) {
    throw new Error('Missing USER_ACCOUNT_ID, ZEPHYR_ACCESS_KEY, or ZEPHYR_SECRET_KEY configuration');
  }
  const qshPath = fullPath.startsWith('/connect/')
    ? fullPath.slice('/connect'.length)
    : fullPath;
  const reqObj = jwt.fromMethodAndUrl(method, qshPath);
  const now = Math.floor(Date.now() / 1000);
  const token = jwt.encodeSymmetric(
    {
      sub: env.USER_ACCOUNT_ID,
      qsh: jwt.createQueryStringHash(reqObj),
      iss: env.ZEPHYR_ACCESS_KEY,
      iat: now,
      exp: now + 360,
    },
    env.ZEPHYR_SECRET_KEY
  );

  const response = await httpsRequest(
    ZEPHYR_HOST,
    fullPath,
    method,
    {
      Authorization: `JWT ${token}`,
      zapiAccessKey: env.ZEPHYR_ACCESS_KEY,
    },
    body
  );
  return assertSuccessfulResponse(response, 'Zephyr', fullPath);
}

function buildQuery(params) {
  return new URLSearchParams(
    Object.entries(params)
      .filter(([, value]) => value !== undefined && value !== null)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => [key, String(value)])
  ).toString();
}

async function getJiraProjectVersions(env, projectKey) {
  const response = await jiraRequest(env, `/rest/api/2/project/${encodeURIComponent(projectKey)}/versions`);
  return response.body;
}

async function queryJiraProjectVersions(projectKey) {
  const versions = await getJiraProjectVersions(getEnv(), projectKey);
  if (!Array.isArray(versions)) {
    throw new Error(`Jira versions response for project "${projectKey}" is not an array`);
  }
  return versions.map(({ id, name, archived, released }) => ({ id, name, archived, released }));
}

// ── 纯按 Cycle Name 遍历项目下的所有版本解析真实 Cycle ID ──────────────────────
async function resolveCycleByName(env, projectKey, cycleName, requestedVersionId) {
  if (typeof cycleName !== 'string' || !cycleName.trim()) {
    throw new Error('cycleName must be a non-empty string');
  }
  if (
    requestedVersionId !== undefined &&
    !/^(?:-1|\d+)$/.test(String(requestedVersionId))
  ) {
    throw new Error(`Invalid versionId: ${requestedVersionId}`);
  }
  // 1. 获取 Project ID
  const proj = await jiraRequest(env, `/rest/api/2/project/${encodeURIComponent(projectKey)}`);
  if (!proj.body?.id) throw new Error(`Project "${projectKey}" not found`);
  const projectId = proj.body.id;

  // 2. Use the requested version, or search every version including Unscheduled.
  let versionIds;
  if (requestedVersionId !== undefined) {
    versionIds = [String(requestedVersionId)];
  } else {
    const versions = await getJiraProjectVersions(env, projectKey);
    const versionList = Array.isArray(versions) ? versions : [];
    versionIds = [...new Set(['-1', ...versionList.map((v) => String(v.id))])];
  }

  const target = cycleName.trim().toLowerCase();
  const allFoundNames = [];
  const versionErrors = [];

  // 3. 遍历各版本查找周期（注意查询参数必须按字母升序排序：projectId 在前，versionId 在后）
  for (const vId of versionIds) {
    const query = buildQuery({ projectId, versionId: vId });
    let res;
    try {
      res = await zephyrRequest(env, `/cycles/search?${query}`);
    } catch (error) {
      if (vId !== '-1' || !error.message.includes('HTTP 400')) throw error;
      versionErrors.push(`${vId}: ${error.message}`);
      continue;
    }
    if (!res.body || typeof res.body !== 'object') continue;

    for (const [id, cycleObj] of Object.entries(res.body)) {
      if (id === 'recordsCount' || !cycleObj || typeof cycleObj !== 'object') continue;
      const cName = String(cycleObj.name || '').trim();
      if (!cName) continue;
      allFoundNames.push(cName);

      // 按名称匹配（不区分大小写）
      if (cName.toLowerCase() === target) {
        return {
          projectId,
          versionId: vId,
          cycleId: cycleObj.id || id,
          cycleName: cName,
        };
      }
    }
  }

  const sample = allFoundNames.slice(0, 10).join(', ');
  throw new Error(
    `未在项目 "${projectKey}" 中找到名称为 "${cycleName}" 的测试周期。\n` +
    `检测到的部分现有周期名称: [${sample || '无'}]` +
    (versionErrors.length ? `\n版本查询错误: ${versionErrors.join('; ')}` : '')
  );
}

// ── 查询 Jira 记录 ───────────────────────────────────────────────────────────
async function searchJiraIssues(jql, includeLabels = false) {
  const env = getEnv();
  const issues = [];
  let nextPageToken;
  const pageSize = 100;

  while (true) {
    const params = {
      jql,
      fields: `summary,issuetype,status${includeLabels ? ',labels' : ''}`,
      maxResults: String(pageSize),
    };
    if (nextPageToken) params.nextPageToken = nextPageToken;
    const query = new URLSearchParams(params);
    const res = await jiraRequest(env, `/rest/api/3/search/jql?${query}`);
    const page = res.body?.issues;
    if (!Array.isArray(page)) {
      throw new Error('Jira search response did not contain an issues array');
    }

    issues.push(
      ...page.map((issue) => ({
        issueKey: issue.key,
        issueId: issue.id,
        issueType: issue.fields?.issuetype?.name,
        summary: issue.fields?.summary,
        status: issue.fields?.status?.name,
        ...(includeLabels ? { labels: issue.fields?.labels } : {}),
      }))
    );

    const nextToken = res.body.nextPageToken;
    if (!nextToken) break;
    if (nextToken === nextPageToken) {
      throw new Error('Jira search returned a repeated nextPageToken');
    }
    if (issues.length >= 10000) {
      throw new Error(`Jira ${includeLabels ? '' : 'Test '}search exceeded the 10000 issue safety limit`);
    }
    nextPageToken = nextToken;
  }

  return issues;
}

function quoteJqlValue(value) {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

async function queryJiraIssuesByFilters({ projectKey, creator, issueType, labels, match }) {
  const clauses = [];
  if (projectKey) clauses.push(`project = ${quoteJqlValue(projectKey)}`);
  if (creator) clauses.push(`creator = ${creator === 'currentUser()' ? creator : quoteJqlValue(creator)}`);
  if (issueType) clauses.push(`issuetype = ${quoteJqlValue(issueType)}`);
  if (labels) {
    const labelClauses = labels.map((label) => `labels = ${quoteJqlValue(label)}`);
    clauses.push(`(${labelClauses.join(match === 'any' ? ' OR ' : ' AND ')})`);
  }
  return searchJiraIssues(`${clauses.join(' AND ')} ORDER BY key ASC`, true);
}

async function queryJiraTestIssues(projectKey) {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(projectKey)) {
    throw new Error(`Invalid Jira project key: ${projectKey}`);
  }
  return searchJiraIssues(
    `project = "${projectKey}" AND issuetype = Test ORDER BY key ASC`
  );
}

async function queryJiraActiveSprintTests(sprintName, projectKey) {
  if (typeof sprintName !== 'string' || !sprintName.trim()) {
    throw new Error('sprintName must be a non-empty string');
  }
  if (projectKey !== undefined && !/^[A-Za-z][A-Za-z0-9_]*$/.test(projectKey)) {
    throw new Error(`Invalid Jira project key: ${projectKey}`);
  }

  const escapedSprintName = sprintName.trim().replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const projectClause = projectKey ? `project = "${projectKey}" AND ` : '';
  const jql =
    `${projectClause}sprint = "${escapedSprintName}" AND ` +
    'sprint in openSprints() AND issuetype = Test ORDER BY key ASC';
  return searchJiraIssues(jql);
}

async function queryJiraStoryTestCases(storyKey) {
  if (!/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(storyKey)) {
    throw new Error(`Invalid Jira issue key: ${storyKey}`);
  }
  return searchJiraIssues(
    `issue in linkedIssues("${storyKey}") AND issuetype = Test ORDER BY key ASC`
  );
}

function jiraAdfToText(node) {
  if (Array.isArray(node)) return node.map(jiraAdfToText).join('');
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'text') return node.text || '';
  if (node.type === 'hardBreak') return '\n';

  const content = (node.content || []).map(jiraAdfToText).join('');
  if (node.type === 'listItem') return `- ${content.trim()}\n`;
  if (node.type === 'paragraph' || node.type === 'heading') return `${content}\n`;
  if (node.type === 'tableCell' || node.type === 'tableHeader') return `${content} | `;
  if (node.type === 'tableRow') return `${content.trim()}\n`;
  return content;
}

async function queryJiraStory(storyKey) {
  if (!/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(storyKey)) {
    throw new Error(`Invalid Jira issue key: ${storyKey}`);
  }

  const env = getEnv();
  const issueRes = await jiraRequest(
    env,
    `/rest/api/3/issue/${encodeURIComponent(storyKey)}?fields=summary,description,issuetype,status,priority,assignee,created,updated,issuelinks`
  );
  const issue = issueRes.body;
  const fields = issue?.fields;
  if (fields?.issuetype?.name?.trim().toLowerCase() !== 'story') {
    throw new Error(`Jira issue "${storyKey}" is not a Story`);
  }

  const linkedIssues = (fields.issuelinks || []).flatMap((link) => {
    const links = [];
    for (const [direction, linkedIssue] of [
      ['outward', link.outwardIssue],
      ['inward', link.inwardIssue],
    ]) {
      if (!linkedIssue) continue;
      links.push({
        issueKey: linkedIssue.key,
        issueType: linkedIssue.fields?.issuetype?.name,
        summary: linkedIssue.fields?.summary,
        status: linkedIssue.fields?.status?.name,
        linkType: link.type?.name,
        direction,
      });
    }
    return links;
  });

  return {
    storyKey: issue.key,
    storyId: issue.id,
    summary: fields.summary,
    description: jiraAdfToText(fields.description).trim(),
    status: fields.status?.name,
    priority: fields.priority?.name,
    assignee: fields.assignee?.displayName,
    created: fields.created,
    updated: fields.updated,
    linkedIssues,
  };
}

function toJiraDescriptionDocument(description) {
  return {
    type: 'doc',
    version: 1,
    content: description.split(/\r\n?|\n/).map((line) => ({
      type: 'paragraph',
      content: line ? [{ type: 'text', text: line }] : [],
    })),
  };
}

function assertJiraIssueType(issueKey, fields, expectedType) {
  if (!fields?.issuetype?.name) {
    throw new Error(`Jira issue "${issueKey}" response is missing its issue type`);
  }
  if (fields.issuetype.name.trim().toLowerCase() !== expectedType.toLowerCase()) {
    throw new Error(`Jira issue "${issueKey}" is type "${fields.issuetype.name}", not "${expectedType}"`);
  }
}

async function getJiraBug(issueKey, extraFields = []) {
  const fields = ['issuetype', 'project', ...extraFields].join(',');
  const response = await jiraRequest(
    getEnv(),
    `/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=${fields}`
  );
  assertJiraIssueType(issueKey, response.body?.fields, 'Bug');
  if (!response.body.fields.project?.key) {
    throw new Error(`Jira issue "${issueKey}" response is missing its project key`);
  }
  return response.body;
}

async function queryJiraBug(issueKey) {
  const issue = await getJiraBug(issueKey, [
    'summary', 'description', 'status', 'priority', 'assignee', 'labels', 'versions', 'created', 'updated',
    ...Object.values(CTV_BUG_FIELDS),
  ]);
  const fields = issue.fields;
  const isCtv = fields.project.key.toUpperCase() === 'CTV';
  const description = isCtv ? fields[CTV_BUG_FIELDS.description] ?? fields.description : fields.description;
  return {
    issueKey: issue.key,
    issueId: issue.id,
    summary: fields.summary,
    description: jiraAdfToText(description).trim(),
    descriptionDocument: description,
    status: fields.status?.name,
    priority: fields.priority?.name,
    assignee: fields.assignee ? {
      accountId: fields.assignee.accountId,
      displayName: fields.assignee.displayName,
    } : null,
    labels: fields.labels,
    affectedVersions: fields.versions?.map(({ id, name }) => ({ id, name })),
    ...(isCtv ? {
      standardDescription: jiraAdfToText(fields.description).trim(),
      standardDescriptionDocument: fields.description,
      severity: fields[CTV_BUG_FIELDS.severity]?.value,
      stageFound: fields[CTV_BUG_FIELDS.stageFound]?.value,
    } : {}),
    created: fields.created,
    updated: fields.updated,
  };
}

function jiraBugFields(projectKey, {
  summary, description, standardDescription, priority, assigneeAccountId, labels, affectedVersionIds, severity, stageFound,
}) {
  const isCtv = projectKey.toUpperCase() === 'CTV';
  if (!isCtv && (severity !== undefined || stageFound !== undefined)) {
    throw new Error('severity and stageFound are only supported for CTV Bugs');
  }
  if (!isCtv && description !== undefined && standardDescription !== undefined) {
    throw new Error('description and standardDescription target the same Jira field outside CTV; supply only one');
  }
  const descriptionField = isCtv ? CTV_BUG_FIELDS.description : 'description';
  return {
    ...(summary !== undefined ? { summary } : {}),
    ...(description !== undefined ? { [descriptionField]: toJiraDescriptionDocument(description) } : {}),
    ...(standardDescription !== undefined ? { description: toJiraDescriptionDocument(standardDescription) } : {}),
    ...(priority !== undefined ? { priority: { name: priority } } : {}),
    ...(assigneeAccountId !== undefined ? {
      assignee: assigneeAccountId === null ? null : { accountId: assigneeAccountId },
    } : {}),
    ...(labels !== undefined ? { labels } : {}),
    ...(affectedVersionIds !== undefined ? { versions: affectedVersionIds.map((id) => ({ id })) } : {}),
    ...(severity !== undefined ? { [CTV_BUG_FIELDS.severity]: { id: CTV_SEVERITY_IDS[severity] } } : {}),
    ...(stageFound !== undefined ? { [CTV_BUG_FIELDS.stageFound]: { id: CTV_STAGE_IDS[stageFound] } } : {}),
  };
}

async function createJiraBug({ projectKey, ...args }) {
  const response = await jiraRequest(getEnv(), '/rest/api/3/issue', 'POST', {
    fields: {
      project: { key: projectKey },
      issuetype: { name: 'Bug' },
      ...jiraBugFields(projectKey, args),
    },
  });
  if (!response.body?.key || !response.body?.id) {
    throw new Error('Jira may have created the Bug but did not return its key and ID; check Jira before retrying');
  }
  return { issueKey: response.body.key, issueId: response.body.id, projectKey, success: true };
}

async function updateJiraBug({ issueKey, ...args }) {
  const issue = await getJiraBug(issueKey);
  await jiraRequest(getEnv(), `/rest/api/3/issue/${encodeURIComponent(issueKey)}`, 'PUT', {
    fields: jiraBugFields(issue.fields.project.key, args),
  });
  return { issueKey, success: true };
}

async function createJiraZephyrTestCase(storyKey, summary, description, testSteps, targetProjectKey) {
  if (
    storyKey !== undefined &&
    (typeof storyKey !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(storyKey))
  ) {
    throw new Error(`Invalid Jira story key: ${storyKey}`);
  }
  if (
    targetProjectKey !== undefined &&
    (typeof targetProjectKey !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*$/.test(targetProjectKey))
  ) {
    throw new Error(`Invalid Jira project key: ${targetProjectKey}`);
  }
  if (storyKey === undefined && targetProjectKey === undefined) {
    throw new Error('projectKey is required when storyKey is not provided');
  }
  if (typeof summary !== 'string' || !summary.trim()) {
    throw new Error('summary must be a non-empty string');
  }
  if (typeof description !== 'string' || !description.trim()) {
    throw new Error('description must be a non-empty string');
  }
  if (!Array.isArray(testSteps) || testSteps.length === 0) {
    throw new Error('testSteps must contain at least one test step');
  }
  for (const [index, testStep] of testSteps.entries()) {
    if (typeof testStep.step !== 'string' || !testStep.step.trim()) {
      throw new Error(`testSteps[${index}].step must be a non-empty string`);
    }
    if (
      typeof testStep.expectedResult !== 'string' ||
      !testStep.expectedResult.trim()
    ) {
      throw new Error(`testSteps[${index}].expectedResult must be a non-empty string`);
    }
    if (testStep.data !== undefined && typeof testStep.data !== 'string') {
      throw new Error(`testSteps[${index}].data must be a string`);
    }
  }

  const env = getEnv();
  let projectKey = targetProjectKey;
  if (storyKey !== undefined) {
    const storyRes = await jiraRequest(
      env,
      `/rest/api/3/issue/${encodeURIComponent(storyKey)}?fields=issuetype,project`
    );
    const storyFields = storyRes.body?.fields;
    if (storyFields?.issuetype?.name?.trim().toLowerCase() !== 'story') {
      throw new Error(`Jira issue "${storyKey}" is not a Story`);
    }
    projectKey ??= storyFields.project?.key;
  }
  if (!projectKey) {
    throw new Error(`Jira Story "${storyKey}" response is missing its project key`);
  }

  const projectRes = await jiraRequest(
    env,
    `/rest/api/2/project/${encodeURIComponent(projectKey)}`
  );
  const projectId = projectRes.body?.id;
  if (!projectId) throw new Error(`Project "${projectKey}" not found`);

  const createRes = await jiraRequest(env, '/rest/api/3/issue', 'POST', {
    fields: {
      project: { key: projectKey },
      issuetype: { name: 'Test' },
      summary: summary.trim(),
      description: toJiraDescriptionDocument(description.trim()),
    },
  });
  const issueKey = createRes.body?.key;
  const issueId = createRes.body?.id;
  if (!issueKey || !issueId) {
    throw new Error('Jira created the Test issue without returning its key and ID');
  }

  let storyLink = null;
  if (storyKey !== undefined) {
    try {
      await jiraRequest(env, '/rest/api/3/issueLink', 'POST', {
        type: { name: 'Test Case' },
        inwardIssue: { key: issueKey },
        outwardIssue: { key: storyKey },
      });
      storyLink = { success: true };
    } catch (error) {
      storyLink = { success: false, error: error.message };
    }
  }

  const steps = [];
  const query = buildQuery({ projectId });
  for (const [index, testStep] of testSteps.entries()) {
    try {
      const stepRes = await zephyrRequest(
        env,
        `/teststep/${encodeURIComponent(issueId)}?${query}`,
        'POST',
        {
          step: testStep.step.trim(),
          data: testStep.data || '',
          result: testStep.expectedResult.trim(),
        }
      );
      steps.push({
        index: index + 1,
        id: stepRes.body?.id,
        success: true,
      });
    } catch (error) {
      steps.push({ index: index + 1, success: false, error: error.message });
    }
  }

  return {
    issueKey,
    issueId,
    projectKey,
    summary: summary.trim(),
    storyKey,
    storyLink,
    zephyrTestDetails: {
      stepCount: testSteps.length,
      steps,
    },
    success: (storyLink === null || storyLink.success) && steps.every((step) => step.success),
  };
}

async function getZephyrTestIssueDetails(issueKey) {
  if (!/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(issueKey)) {
    throw new Error(`Invalid Jira issue key: ${issueKey}`);
  }
  const env = getEnv();
  const issueRes = await jiraRequest(
    env,
    `/rest/api/2/issue/${encodeURIComponent(issueKey)}?fields=issuetype,project`
  );
  const fields = issueRes.body?.fields;
  if (fields?.issuetype?.name?.trim().toLowerCase() !== 'test') {
    throw new Error(`Jira issue "${issueKey}" is not a Test`);
  }
  const projectId = fields.project?.id;
  if (!projectId) {
    throw new Error(`Jira Test "${issueKey}" response is missing its project ID`);
  }
  if (!issueRes.body?.id) {
    throw new Error(`Jira Test "${issueKey}" response is missing its issue ID`);
  }
  return { env, issueId: issueRes.body.id, projectId };
}

async function queryZephyrTestSteps(issueKey) {
  const { env, issueId, projectId } = await getZephyrTestIssueDetails(issueKey);
  const response = await zephyrRequest(
    env,
    `/teststep/${encodeURIComponent(issueId)}?${buildQuery({ projectId })}`
  );
  return { issueKey, testSteps: response.body };
}

async function updateZephyrTestStep(issueKey, stepId, step, data, expectedResult) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(stepId))) {
    throw new Error(`Invalid Zephyr test step ID: ${stepId}`);
  }
  if (typeof step !== 'string' || !step.trim()) {
    throw new Error('step must be a non-empty string');
  }
  if (typeof data !== 'string') {
    throw new Error('data must be a string');
  }
  if (typeof expectedResult !== 'string' || !expectedResult.trim()) {
    throw new Error('expectedResult must be a non-empty string');
  }

  const { env, issueId, projectId } = await getZephyrTestIssueDetails(issueKey);

  await zephyrRequest(
    env,
    `/teststep/${encodeURIComponent(issueId)}/${encodeURIComponent(stepId)}?${buildQuery({ projectId })}`,
    'PUT',
    {
      id: String(stepId),
      step: step.trim(),
      data,
      result: expectedResult.trim(),
    }
  );

  return { issueKey, stepId: String(stepId), success: true };
}

async function deleteZephyrTestStep(issueKey, stepId) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(stepId))) {
    throw new Error(`Invalid Zephyr test step ID: ${stepId}`);
  }

  const { env, issueId, projectId } = await getZephyrTestIssueDetails(issueKey);
  await zephyrRequest(
    env,
    `/teststep/${encodeURIComponent(issueId)}/${encodeURIComponent(stepId)}?${buildQuery({ projectId })}`,
    'DELETE'
  );

  return { issueKey, stepId: String(stepId), success: true };
}

async function createZephyrCycleWithStoryTests(projectKey, versionId, cycleName, storyKey) {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(projectKey)) {
    throw new Error(`Invalid Jira project key: ${projectKey}`);
  }
  if (!/^(?:-1|\d+)$/.test(String(versionId))) {
    throw new Error(`Invalid versionId: ${versionId}`);
  }
  if (typeof cycleName !== 'string' || !cycleName.trim()) {
    throw new Error('cycleName must be a non-empty string');
  }

  const env = getEnv();
  const projectRes = await jiraRequest(
    env,
    `/rest/api/2/project/${encodeURIComponent(projectKey)}`
  );
  const projectId = projectRes.body?.id;
  if (!projectId) throw new Error(`Project "${projectKey}" not found`);

  const versionString = String(versionId);
  const listCycles = async () => {
    const query = buildQuery({ projectId, versionId: versionString });
    const response = await zephyrRequest(env, `/cycles/search?${query}`);
    const body = response.body;
    if (Array.isArray(body)) return body;
    if (!body || typeof body !== 'object') {
      throw new Error('Zephyr cycles response is invalid');
    }
    return Object.entries(body)
      .filter(([key, value]) => key !== 'recordsCount' && value && typeof value === 'object')
      .map(([id, value]) => ({ ...value, id: value.id || id }));
  };

  const normalizedCycleName = cycleName.trim().toLowerCase();
  const existingCycles = await listCycles();
  const existingCycle = existingCycles.find(
    (cycle) => String(cycle.name || '').trim().toLowerCase() === normalizedCycleName
  );
  if (existingCycle) {
    throw new Error(
      `Cycle "${cycleName}" already exists in version "${versionString}" ` +
      `(cycleId: ${existingCycle.id})`
    );
  }

  const testCases = await queryJiraStoryTestCases(storyKey);
  if (!testCases.length) {
    throw new Error(`No linked Jira Test cases found for story "${storyKey}"`);
  }

  const cycleRes = await zephyrRequest(env, '/cycle', 'POST', {
    name: cycleName.trim(),
    projectId: Number(projectId),
    versionId: Number(versionString),
  });
  let cycleId = cycleRes.body?.id || cycleRes.body?.cycleId;
  if (!cycleId) {
    const createdCycles = await listCycles();
    cycleId = createdCycles.find(
      (cycle) => String(cycle.name || '').trim().toLowerCase() === normalizedCycleName
    )?.id;
  }
  if (!cycleId) {
    throw new Error(
      `Cycle "${cycleName}" may have been created, but Zephyr did not return its cycle ID`
    );
  }

  const results = [];
  for (const testCase of testCases) {
    try {
      const executionRes = await zephyrRequest(env, '/execution', 'POST', {
        issueId: Number(testCase.issueId),
        projectId: Number(projectId),
        versionId: Number(versionString),
        cycleId,
        status: { id: STATUS_MAP.unexecuted },
      });
      results.push({
        issueKey: testCase.issueKey,
        executionId: executionRes.body?.id || executionRes.body?.execution?.id,
        status: 'UNEXECUTED',
        success: true,
      });
    } catch (error) {
      results.push({ issueKey: testCase.issueKey, success: false, error: error.message });
    }
  }

  return {
    cycleName: cycleName.trim(),
    cycleId,
    projectKey,
    versionId: versionString,
    testCaseCount: testCases.length,
    executions: results,
  };
}

async function createZephyrCycleFolderWithTests({
  projectKey,
  versionId,
  cycleName,
  folderName,
  issueKeys = [],
  description,
}) {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(projectKey)) {
    throw new Error(`Invalid Jira project key: ${projectKey}`);
  }
  if (!/^(?:-1|\d+)$/.test(String(versionId))) {
    throw new Error(`Invalid versionId: ${versionId}`);
  }
  if (typeof cycleName !== 'string' || !cycleName.trim()) {
    throw new Error('cycleName must be a non-empty string');
  }
  if (typeof folderName !== 'string' || !folderName.trim()) {
    throw new Error('folderName must be a non-empty string');
  }
  if (!Array.isArray(issueKeys)) {
    throw new Error('issueKeys must be an array of Jira Test issue keys');
  }
  if (new Set(issueKeys).size !== issueKeys.length) {
    throw new Error('issueKeys must not contain duplicates');
  }
  for (const [index, issueKey] of issueKeys.entries()) {
    if (typeof issueKey !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(issueKey)) {
      throw new Error(`Invalid Jira issue key at issueKeys[${index}]: ${issueKey}`);
    }
  }
  if (description !== undefined && typeof description !== 'string') {
    throw new Error('description must be a string');
  }

  const env = getEnv();
  const resolved = await resolveCycleByName(env, projectKey, cycleName, versionId);
  const testDetails = await Promise.all(issueKeys.map((key) => getZephyrTestIssueDetails(key)));
  for (const [index, test] of testDetails.entries()) {
    if (String(test.projectId) !== String(resolved.projectId)) {
      throw new Error(
        `Jira Test "${issueKeys[index]}" belongs to a different project than "${projectKey}"`
      );
    }
  }

  const name = folderName.trim();
  const { projectId, versionId: resolvedVersionId, cycleId } = resolved;
  const folderQuery = buildQuery({ projectId, versionId: resolvedVersionId, cycleId });
  const findMatchingFolders = async () => {
    const { body } = await zephyrRequest(env, `/folders?${folderQuery}`);
    if (!Array.isArray(body) || body.some((folder) => typeof folder?.name !== 'string')) {
      throw new Error(`Zephyr returned an invalid folder list for cycle "${resolved.cycleName}"`);
    }
    return body.filter((folder) => folder.name.trim().toLowerCase() === name.toLowerCase());
  };
  const existingFolders = await findMatchingFolders();
  if (existingFolders.length > 0) {
    const existingId = existingFolders[0].id;
    throw new Error(
      `Folder "${name}" already exists in cycle "${resolved.cycleName}"` +
      (existingId ? ` (folderId: ${existingId})` : '')
    );
  }

  const folderRequest = {
    name,
    description: description ?? '',
    projectId: Number(projectId),
    versionId: Number(resolvedVersionId),
    cycleId: String(cycleId),
    clearCustomFieldsFlag: true,
  };
  const folderResponse = await zephyrRequestAtVersion(
    env,
    '3.0',
    '/folder',
    'POST',
    folderRequest
  );
  if (folderResponse.body?.success === false) {
    throw new Error(`Zephyr rejected creation of folder "${name}"`);
  }

  const isFolderId = (id) =>
    (typeof id === 'string' || typeof id === 'number') && String(id).trim() !== '';
  let folderId = folderResponse.body?.id ?? folderResponse.body?.folder?.id;
  if (!isFolderId(folderId)) {
    const unverified = `Folder "${name}" may have been created, but its ID could not be verified`;
    let matches;
    try {
      matches = await findMatchingFolders();
    } catch (error) {
      throw new Error(`${unverified}: ${error.message}`, { cause: error });
    }
    if (matches.length !== 1 || !isFolderId(matches[0].id)) {
      throw new Error(`${unverified}: expected one matching folder with an ID`);
    }
    folderId = matches[0].id;
  }

  const folder = {
    projectKey,
    cycleName: resolved.cycleName,
    cycleId,
    versionId: String(resolvedVersionId),
    folderName: name,
    folderId: String(folderId),
    issueKeys,
    success: true,
  };
  if (issueKeys.length === 0) return folder;

  const addTestsRequest = {
    issues: issueKeys,
    versionId: Number(resolvedVersionId),
    projectId: Number(projectId),
    method: '1',
    folderId: String(folderId),
  };
  try {
    const addTestsResponse = await zephyrRequest(
      env,
      `/executions/add/cycle/${encodeURIComponent(cycleId)}`,
      'POST',
      addTestsRequest
    );
    return { ...folder, zephyrResponse: addTestsResponse.body };
  } catch (error) {
    throw new Error(
      `Folder "${name}" was created (folderId: ${folderId}), ` +
      `but adding tests to cycle "${resolved.cycleName}" failed: ${error.message}`
    );
  }
}

async function updateJiraIssueStatus(issueKey, targetStatus, issueType) {
  const env = getEnv();
  const encodedIssueKey = encodeURIComponent(issueKey);
  const issueRes = await jiraRequest(
    env,
    `/rest/api/2/issue/${encodedIssueKey}?fields=issuetype,status`
  );
  const fields = issueRes.body?.fields;
  assertJiraIssueType(issueKey, fields, issueType);
  if (fields.status?.name?.trim().toLowerCase() === targetStatus.trim().toLowerCase()) {
    return {
      issueKey,
      fromStatus: fields.status.name,
      status: fields.status.name,
      success: true,
      unchanged: true,
    };
  }

  const transitionsRes = await jiraRequest(
    env,
    `/rest/api/2/issue/${encodedIssueKey}/transitions?expand=transitions.fields`
  );
  const transitions = transitionsRes.body?.transitions;
  if (!Array.isArray(transitions)) {
    throw new Error(`Jira transitions response for "${issueKey}" is invalid`);
  }

  const transition = transitions.find(
    (item) => item.to?.name?.trim().toLowerCase() === targetStatus.trim().toLowerCase()
  );
  if (!transition) {
    const availableStatuses = transitions.map((item) => item.to?.name).filter(Boolean);
    throw new Error(
      `No available Jira transition to "${targetStatus}" for "${issueKey}". ` +
      `Available statuses: ${availableStatuses.join(', ') || 'none'}`
    );
  }

  await jiraRequest(env, `/rest/api/2/issue/${encodedIssueKey}/transitions`, 'POST', {
    transition: { id: String(transition.id) },
  });

  return {
    issueKey,
    fromStatus: fields.status?.name,
    status: transition.to.name,
    success: true,
  };
}

async function updateJiraTestStatuses(issueKeys, targetStatus) {
  if (!Array.isArray(issueKeys) || issueKeys.length === 0) {
    throw new Error('issueKeys must contain at least one Jira issue key');
  }
  if (typeof targetStatus !== 'string' || !targetStatus.trim()) {
    throw new Error('targetStatus must be a non-empty string');
  }

  const results = [];
  for (const issueKey of issueKeys) {
    try {
      results.push(await updateJiraIssueStatus(issueKey, targetStatus, 'Test'));
    } catch (error) {
      results.push({ issueKey, success: false, error: error.message });
    }
  }
  return results;
}

async function updateJiraLabels(issueKey, operation, labels) {
  if (operation !== 'set' && labels.length === 0) {
    throw new Error('labels must contain at least one label for add or remove');
  }

  const update = operation === 'set'
    ? [{ set: labels }]
    : labels.map((label) => ({ [operation]: label }));
  await jiraRequest(getEnv(), `/rest/api/3/issue/${encodeURIComponent(issueKey)}`, 'PUT', {
    update: { labels: update },
  });
  return { issueKey, operation, labels, success: true };
}

async function searchCycleExecutions(env, projectId, versionId, cycleId, issueId) {
  const executions = [];
  let offset = 0;
  const pageSize = 50;

  while (true) {
    const query = buildQuery({
      issueId,
      offset,
      projectId,
      size: pageSize,
      versionId,
    });
    const res = await zephyrRequest(
      env,
      `/executions/search/cycle/${encodeURIComponent(cycleId)}?${query}`
    );
    const page = res.body?.searchObjectList;
    if (!Array.isArray(page)) {
      throw new Error(`Zephyr executions response for cycle "${cycleId}" is invalid`);
    }

    executions.push(...page);
    offset += page.length;
    const totalCount = Number(res.body.totalCount);
    if (page.length === 0 || page.length < pageSize ||
        (Number.isFinite(totalCount) && executions.length >= totalCount)) {
      break;
    }
  }

  return executions;
}

// ── 查询指定 Cycle Name 下的所有测试执行状态 ─────────────────────────────────
async function queryExecutions(projectKey, cycleName, versionId) {
  const env = getEnv();
  const resolved = await resolveCycleByName(env, projectKey, cycleName, versionId);
  const items = await searchCycleExecutions(
    env,
    resolved.projectId,
    resolved.versionId,
    resolved.cycleId
  );
  const STATUS_NAME_MAP = { '-1': 'UNEXECUTED', '1': 'PASS', '2': 'FAIL', '3': 'WIP', '4': 'BLOCKED' };

  return items.map((e) => {
    const exec = e.execution || e;
    const rawStatus = exec.status;
    const statusId =
      rawStatus && typeof rawStatus === 'object' ? rawStatus.id : rawStatus;
    const status =
      rawStatus && typeof rawStatus === 'object'
        ? rawStatus.name || STATUS_NAME_MAP[String(statusId)] || JSON.stringify(rawStatus)
        : STATUS_NAME_MAP[String(statusId)] || String(statusId);
    return {
      issueKey: e.issueKey,
      executionId: exec.id,
      status,
    };
  });
}

async function linkZephyrExecutionBug(issueKey, executionId, bugKey) {
  const { env, issueId, projectId } = await getZephyrTestIssueDetails(issueKey);
  const bug = await getJiraBug(bugKey);
  const bugId = Number(bug.id);
  if (!Number.isSafeInteger(bugId) || bugId <= 0) {
    throw new Error(`Jira Bug "${bugKey}" response has an invalid issue ID`);
  }

  const query = buildQuery({ issueId, projectId });
  const path = `/execution/${encodeURIComponent(executionId)}?${query}`;
  async function readExecution() {
    const response = await zephyrRequest(env, path);
    const execution = response.body?.execution?.execution;
    if (
      !execution || String(execution.id) !== executionId ||
      String(execution.issueId) !== String(issueId) ||
      String(execution.projectId) !== String(projectId) ||
      !execution.cycleId || !Number.isSafeInteger(execution.versionId) ||
      !Array.isArray(execution.defects) ||
      execution.defects.some((defect) => !Number.isSafeInteger(defect?.id) || defect.id <= 0)
    ) {
      throw new Error(`Zephyr execution "${executionId}" response is invalid or does not belong to "${issueKey}"`);
    }
    return execution;
  }

  const execution = await readExecution();
  const existingIds = execution.defects.map((defect) => defect.id);
  if (existingIds.includes(bugId)) {
    return { issueKey, executionId, bugKey, success: true, unchanged: true };
  }

  await zephyrRequest(env, `/execution/${encodeURIComponent(executionId)}`, 'PUT', {
    cycleId: execution.cycleId,
    projectId: execution.projectId,
    versionId: execution.versionId,
    issueId: execution.issueId,
    id: execution.id,
    defects: [...existingIds, bugId],
  });
  let updated;
  try {
    updated = await readExecution();
  } catch (error) {
    throw new Error(`Zephyr execution "${executionId}" update may have succeeded, but verification failed: ${error.message}`);
  }
  const updatedIds = new Set(updated.defects.map((defect) => defect.id));
  if (![...existingIds, bugId].every((id) => updatedIds.has(id))) {
    throw new Error(`Zephyr execution "${executionId}" update could not be verified; inspect its defects before retrying`);
  }
  return { issueKey, executionId, bugKey, success: true, unchanged: false };
}

// ── 批量更新指定 Cycle Name 下特定 Issue 的状态 ──────────────────────────────
async function updateExecutions(projectKey, cycleName, issueKeys, statusLabel) {
  const env = getEnv();
  const statusCode = STATUS_MAP[statusLabel.toLowerCase()];
  if (statusCode === undefined) throw new Error(`Invalid status: ${statusLabel}`);

  const { projectId, versionId, cycleId } = await resolveCycleByName(env, projectKey, cycleName);
  const today = new Date().toISOString().slice(0, 10);
  const comment = `Status set to ${statusLabel.toUpperCase()} by Copilot Agent - ${today}`;

  const results = [];
  for (const key of issueKeys) {
    const issueRes = await jiraRequest(
      env,
      `/rest/api/2/issue/${encodeURIComponent(key)}?fields=id`
    );
    const issueId = issueRes.body?.id;
    if (!issueId) {
      results.push({ issueKey: key, success: false, error: 'Issue not found in Jira' });
      continue;
    }

    const executions = await searchCycleExecutions(env, projectId, versionId, cycleId, issueId);
    if (!executions.length) {
      results.push({ issueKey: key, success: false, error: 'No execution record found in this cycle' });
      continue;
    }

    for (const item of executions) {
      const exec = item.execution || item;
      const updateRes = await zephyrRequest(env, `/execution/${exec.id}`, 'PUT', {
        id: exec.id,
        issueId: Number(issueId),
        projectId: Number(projectId),
        versionId: Number(versionId),
        cycleId,
        status: { id: statusCode },
        comment,
      });

      results.push({
        issueKey: key,
        executionId: exec.id,
        success: true,
        status: statusLabel.toUpperCase(),
      });
    }
  }
  return results;
}

// ── MCP Server 注册 ──────────────────────────────────────────────────────────
function createMcpServer() {
  const server = new McpServer({ name: 'private-atlassian-mcp', version });

  function registerTool(name, description, inputSchema, handler) {
    server.registerTool(name, { description, inputSchema }, async (args) => {
      try {
        const data = await handler(args);
        return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Error: ${err.message}` }],
        };
      }
    });
  }

  const confluenceId = z.string().regex(/^\d+$/);
  registerTool(
    'search_confluence_pages',
    'Search Confluence pages using optional CQL conditions. Returns one page of results and a nextCursor; repeat with the same CQL and nextCursor for more.',
    z.strictObject({
      cql: z.string().trim().min(1).optional().describe('Optional CQL condition, e.g. space = "DOC" AND text ~ "search"'),
      cursor: z.string().min(1).optional().describe('nextCursor from a previous search with the same CQL'),
      limit: z.number().int().min(1).max(100).optional().describe('Maximum results per request, default 25'),
    }),
    searchConfluencePages
  );
  registerTool(
    'get_confluence_page',
    'Read a Confluence page by ID, including its storage-format body and current version.',
    z.strictObject({
      pageId: confluenceId.describe('Numeric Confluence page ID'),
    }),
    ({ pageId }) => getConfluencePage(pageId)
  );
  registerTool(
    'create_confluence_page',
    'Create Confluence content. Defaults to a published page; also supports live_doc, whiteboard, database, blog, smart_link, and folder. Page, live_doc, and blog require a storage-format body. Smart links require embedUrl. Blog posts cannot have a parent.',
    z.strictObject({
      type: z.enum(['page', 'live_doc', 'whiteboard', 'database', 'blog', 'smart_link', 'folder'])
        .optional().describe('Content type; defaults to page'),
      spaceId: confluenceId.describe('Numeric Confluence space ID'),
      parentId: confluenceId.optional().describe('Optional parent content ID; not supported for blog'),
      title: z.string().trim().min(1).describe('Content title'),
      body: z.string().optional().describe('Required for page, live_doc, and blog; Confluence storage format, not Markdown'),
      embedUrl: z.url().optional().describe('Required for smart_link; target URL'),
      templateKey: z.string().trim().min(1).optional().describe('Optional whiteboard template key'),
      locale: z.string().trim().min(1).optional().describe('Optional whiteboard template locale'),
    }).superRefine((args, ctx) => {
      const type = args.type ?? 'page';
      const needsBody = ['page', 'live_doc', 'blog'].includes(type);
      if (needsBody && args.body === undefined) {
        ctx.addIssue({ code: 'custom', path: ['body'], message: `body is required for ${type}` });
      } else if (!needsBody && args.body !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['body'], message: `body is not supported for ${type}` });
      }
      if (type === 'smart_link' && args.embedUrl === undefined) {
        ctx.addIssue({ code: 'custom', path: ['embedUrl'], message: 'embedUrl is required for smart_link' });
      } else if (type !== 'smart_link' && args.embedUrl !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['embedUrl'], message: `embedUrl is not supported for ${type}` });
      }
      if (type === 'blog' && args.parentId !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['parentId'], message: 'parentId is not supported for blog' });
      }
      for (const field of ['templateKey', 'locale']) {
        if (type !== 'whiteboard' && args[field] !== undefined) {
          ctx.addIssue({ code: 'custom', path: [field], message: `${field} is only supported for whiteboard` });
        }
      }
    }).meta({
      anyOf: [
        { properties: { type: { const: 'page' } }, required: ['body'] },
        { properties: { type: { enum: ['live_doc', 'blog'] } }, required: ['type', 'body'] },
        { properties: { type: { const: 'smart_link' } }, required: ['type', 'embedUrl'] },
        { properties: { type: { enum: ['whiteboard', 'database', 'folder'] } }, required: ['type'] },
      ],
    }),
    createConfluencePage
  );
  registerTool(
    'update_confluence_page',
    'Replace a published Confluence page title and complete storage-format body. Supply the version read from get_confluence_page; stale versions fail rather than overwrite newer changes. Updating may affect an existing draft.',
    z.strictObject({
      pageId: confluenceId.describe('Numeric Confluence page ID'),
      title: z.string().trim().min(1).describe('Complete page title'),
      body: z.string().describe('Complete replacement body in Confluence storage format, not Markdown'),
      version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER - 1)
        .describe('Current version.number from get_confluence_page'),
      message: z.string().optional().describe('Optional version message'),
    }),
    updateConfluencePage
  );

  const labelSearchFields = {
    labels: z.array(z.string().min(1).regex(/^\S+$/)).min(1)
      .describe('One or more Jira labels without whitespace'),
    match: z.enum(['all', 'any']).optional()
      .describe('Match all labels (default) or any label'),
    projectKey: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/).optional()
      .describe('Optional Jira project key, e.g. "CTV"'),
  };
  registerTool(
    'query_jira_issues_by_labels',
    'Query Jira issues of any type by labels, optionally limited to a project. Match all labels by default or any label when requested.',
    z.strictObject(labelSearchFields),
    queryJiraIssuesByFilters
  );
  registerTool(
    'query_jira_issues_by_creator',
    'Query issues by creator (not the reporter or assignee). Defaults to the Jira API authenticated user; optionally specify an account ID and filter by project, issue type, and labels. Results include Jira statuses and labels.',
    z.strictObject({
      ...labelSearchFields,
      labels: labelSearchFields.labels.optional(),
      creator: z.union([z.literal('currentUser()'), z.string().regex(/^[A-Za-z0-9_:-]+$/)]).optional()
        .describe('Atlassian account ID, or currentUser() for the Jira API authenticated user (default).'),
      issueType: z.string().trim().min(1).optional()
        .describe('Optional Jira issue type name, e.g. "Test"'),
    }),
    (args) => queryJiraIssuesByFilters({ ...args, creator: args.creator ?? 'currentUser()' })
  );
  const jiraIssueKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_]*-\d+$/);
  const bugFields = {
    summary: z.string().trim().min(1).describe('Bug summary in English'),
    description: z.string().trim().min(1)
      .describe(`Complete plain-text description in English. For CTV this sets Bug Description; use the following template, fill applicable details, and mark unavailable details as N/A:\n${CTV_BUG_DESCRIPTION_TEMPLATE}\nSeparate lines become Jira paragraphs.`),
    priority: z.string().trim().min(1).optional().describe('Jira priority name'),
    assigneeAccountId: z.string().trim().min(1).nullable().optional()
      .describe('Atlassian account ID; null unassigns the Bug'),
    labels: z.array(z.string().min(1).regex(/^\S+$/)).optional()
      .describe('Complete label list; an empty list clears labels'),
    affectedVersionIds: z.array(z.string().regex(/^\d+$/)).optional()
      .describe('Complete Jira Affects versions list (not Fix versions), as IDs from query_jira_project_versions. Use [] to clear if Jira allows it.'),
    severity: z.enum(Object.keys(CTV_SEVERITY_IDS)).optional()
      .describe('CTV only: Severity (migrated 2). Omit to use the Jira default on creation or keep the current value on edit.'),
    stageFound: z.enum(Object.keys(CTV_STAGE_IDS)).optional()
      .describe('CTV only: Stage the bug was found. Omit to use the Jira default on creation or keep the current value on edit.'),
  };
  registerTool(
    'query_jira_project_versions',
    'List Jira project versions with their IDs and names. Use the IDs for the Affects versions field on Bugs.',
    z.strictObject({ projectKey: labelSearchFields.projectKey.unwrap() }),
    ({ projectKey }) => queryJiraProjectVersions(projectKey)
  );
  registerTool(
    'query_jira_bugs',
    'List Jira Bugs in a project, including their status and labels.',
    z.strictObject({ projectKey: labelSearchFields.projectKey.unwrap() }),
    ({ projectKey }) => queryJiraIssuesByFilters({ projectKey, issueType: 'Bug' })
  );
  registerTool(
    'query_jira_bug',
    'Read a Jira Bug, including its description, status, priority, assignee, labels, and affected versions. For CTV, also returns the separate standard Description, severity, and stageFound.',
    z.strictObject({ issueKey: jiraIssueKey.describe('Jira Bug issue key') }),
    ({ issueKey }) => queryJiraBug(issueKey)
  );
  registerTool(
    'create_jira_bug',
    'Create a Jira Bug. For CTV, description sets Bug Description; to set the standard Description, call update_jira_bug with standardDescription after creation. Supply affectedVersionIds if the project requires Affects versions. Write the summary and description in English, including reproduction steps, expected and actual results when applicable.',
    z.strictObject({
      projectKey: labelSearchFields.projectKey.unwrap(),
      ...bugFields,
    }),
    createJiraBug
  );
  const bugUpdateFields = {
    ...bugFields,
    summary: bugFields.summary.optional(),
    description: bugFields.description.optional(),
    standardDescription: z.string().trim().min(1).optional()
      .describe('Complete plain-text replacement for the standard Jira Description, not CTV Bug Description. Outside CTV, supply either this or description, not both. Separate lines become Jira paragraphs.'),
  };
  const bugUpdateFieldNames = Object.keys(bugUpdateFields);
  registerTool(
    'update_jira_bug',
    'Update supplied Jira Bug fields only. Use standardDescription for Jira Description; for CTV, description sets the separate Bug Description. Description fields, labels, and affectedVersionIds replace their complete existing values; null assigneeAccountId unassigns. Write Jira content in English.',
    z.strictObject({
      issueKey: jiraIssueKey.describe('Jira Bug issue key'),
      ...bugUpdateFields,
    }).refine(
      (args) => bugUpdateFieldNames.some((field) => args[field] !== undefined),
      { message: 'Supply at least one Bug field to update' }
    ).meta({
      anyOf: bugUpdateFieldNames.map((field) => ({ required: [field] })),
    }),
    updateJiraBug
  );
  registerTool(
    'update_jira_bug_status',
    'Transition a Jira Bug to a status available in its current workflow.',
    z.strictObject({
      issueKey: jiraIssueKey.describe('Jira Bug issue key'),
      targetStatus: z.string().trim().min(1).describe('Destination Jira workflow status'),
    }),
    ({ issueKey, targetStatus }) => updateJiraIssueStatus(issueKey, targetStatus, 'Bug')
  );
  registerTool(
    'query_jira_test_issues',
    'Query Jira issues of type Test in a project, including each issue status.',
    z.looseObject({
      projectKey: z.string().describe('Jira Project Key, e.g. "CTV"'),
    }),
    ({ projectKey }) => queryJiraTestIssues(projectKey)
  );
  registerTool(
    'query_jira_active_sprint_tests',
    'Query Test issues in a named active Jira sprint and return their Jira statuses.',
    z.looseObject({
      sprintName: z.string().describe('Active Jira sprint name, e.g. "SHZ_VSE-2621"'),
      projectKey: z.string().describe('Optional Jira Project Key, e.g. "CTV"').optional(),
    }),
    ({ sprintName, projectKey }) => queryJiraActiveSprintTests(sprintName, projectKey)
  );
  registerTool(
    'query_jira_story_test_cases',
    'Query Jira Test issues linked to a story and return their Jira statuses.',
    z.looseObject({
      storyKey: z.string().describe('Jira story key, e.g. "CTV-41940"'),
    }),
    ({ storyKey }) => queryJiraStoryTestCases(storyKey)
  );
  registerTool(
    'query_jira_story',
    'Query a Jira Story and its linked issues.',
    z.looseObject({
      storyKey: z.string().describe('Jira story key, e.g. "CTV-41940"'),
    }),
    ({ storyKey }) => queryJiraStory(storyKey)
  );
  registerTool(
    'create_jira_zephyr_test_case',
    'Create a Jira Test with ordered Zephyr Squad steps. Link it to a Story only when storyKey is supplied. Write all Jira content in English. Use relevant sections such as Objective, Preconditions, or Notes in the plain-text description as needed.',
    z.strictObject({
      storyKey: z.string().min(1).regex(/^[A-Za-z][A-Za-z0-9_]*-\d+$/)
        .describe('Optional existing Jira Story key. Supply only when the Test should be linked to that Story.').optional(),
      projectKey: z.string().min(1).regex(/^[A-Za-z][A-Za-z0-9_]*$/)
        .describe('Target project for the new Test, e.g. "SMT". Required without storyKey; otherwise defaults to the Story project.').optional(),
      summary: z.string().min(1)
        .describe('Use the format "[<feature/area>] <behavior being verified>", e.g. "[Search] Verify filtering by keyword"'),
      description: z.string().min(1)
        .describe('Plain-text description; optionally use relevant labeled sections such as Objective, Preconditions, and Notes. Omit sections that do not apply. Separate lines become Jira paragraphs.'),
      testSteps: z.array(z.strictObject({
        step: z.string().min(1).describe('One concrete action to perform at this point in the test'),
        data: z.string().describe('Input data for this action; omit or use an empty string when not needed').optional(),
        expectedResult: z.string().min(1).describe('Observable result expected after performing the action'),
      })).min(1).describe('Zephyr Squad steps in execution order; provide at least one step.'),
    }).meta({
      // The handler enforces this condition; metadata publishes it to MCP clients.
      anyOf: [{ required: ['projectKey'] }, { required: ['storyKey'] }],
    }),
    ({ storyKey, summary, description, testSteps, projectKey }) =>
      createJiraZephyrTestCase(storyKey, summary, description, testSteps, projectKey)
  );
  registerTool(
    'query_zephyr_test_steps',
    'Query Zephyr Squad test steps for a Jira Test issue, including their step IDs.',
    z.looseObject({
      issueKey: z.string().describe('Jira Test issue key, e.g. "CTV-41940"'),
    }),
    ({ issueKey }) => queryZephyrTestSteps(issueKey)
  );
  registerTool(
    'update_zephyr_test_step',
    'Replace an existing Zephyr Squad test step. Supply all fields because the update replaces the step content.',
    z.looseObject({
      issueKey: z.string().describe('Jira Test issue key, e.g. "CTV-41940"'),
      stepId: z.string().describe('Zephyr test step ID returned by query_zephyr_test_steps'),
      step: z.string().describe('Updated action to perform'),
      data: z.string().describe('Updated input data; use an empty string when there is no data'),
      expectedResult: z.string().describe('Updated expected result'),
    }),
    ({ issueKey, stepId, step, data, expectedResult }) =>
      updateZephyrTestStep(issueKey, stepId, step, data, expectedResult)
  );
  registerTool(
    'delete_zephyr_test_step',
    'Delete an existing Zephyr Squad test step from a Jira Test issue.',
    z.looseObject({
      issueKey: z.string().describe('Jira Test issue key, e.g. "CTV-41940"'),
      stepId: z.string().describe('Zephyr test step ID returned by query_zephyr_test_steps'),
    }),
    ({ issueKey, stepId }) => deleteZephyrTestStep(issueKey, stepId)
  );
  registerTool(
    'create_zephyr_cycle_with_story_tests',
    'Create a Zephyr Squad cycle in a version and add all Test cases linked to a Jira story as unexecuted executions.',
    z.looseObject({
      projectKey: z.string().describe('Jira Project Key, e.g. "CTV"'),
      versionId: z.string().describe('Jira version ID for the new cycle, e.g. "30087"'),
      cycleName: z.string().describe('Name for the new Zephyr cycle'),
      storyKey: z.string().describe('Story key whose linked Test cases should be added'),
    }),
    ({ projectKey, versionId, cycleName, storyKey }) =>
      createZephyrCycleWithStoryTests(projectKey, versionId, cycleName, storyKey)
  );
  registerTool(
    'create_zephyr_cycle_folder_with_tests',
    'Create a folder under an existing Zephyr Squad cycle and optionally add Jira Test issues as unexecuted executions.',
    z.strictObject({
      projectKey: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/)
        .describe('Jira project key, e.g. "CTV"'),
      versionId: z.string().regex(/^(?:-1|\d+)$/)
        .describe('Jira version ID for the existing cycle, or "-1" for Unscheduled'),
      cycleName: z.string().trim().min(1)
        .describe('Existing Zephyr Squad cycle name'),
      folderName: z.string().trim().min(1).max(255)
        .describe('Name of the new folder inside the existing cycle'),
      issueKeys: z.array(jiraIssueKey).max(100).optional()
        .describe('Jira Test issue keys to add. Omit or pass an empty array to create an empty folder.'),
      description: z.string().optional()
        .describe('Optional folder description'),
    }),
    (args) => createZephyrCycleFolderWithTests(args)
  );
  registerTool(
    'update_jira_test_status',
    'Transition Jira issues of type Test to a target status available in their workflow.',
    z.looseObject({
      issueKeys: z.array(z.string()).describe('Jira Test issue keys, e.g. ["CTV-41328"]'),
      targetStatus: z.string().describe('Destination Jira workflow status, e.g. "In Progress"'),
    }),
    ({ issueKeys, targetStatus }) => updateJiraTestStatuses(issueKeys, targetStatus)
  );
  registerTool(
    'update_jira_labels',
    'Update labels on any Jira issue. Add or remove individual labels without replacing other labels, or set the complete list; set with an empty list clears all labels.',
    z.strictObject({
      issueKey: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*-\d+$/)
        .describe('Jira issue key, e.g. "CTV-41328"'),
      operation: z.enum(['add', 'remove', 'set'])
        .describe('Add labels, remove labels, or set the complete label list'),
      labels: z.array(z.string().min(1).regex(/^\S+$/))
        .describe('Labels without whitespace; an empty list is allowed only for set'),
    }),
    ({ issueKey, operation, labels }) => updateJiraLabels(issueKey, operation, labels)
  );
  registerTool(
    'query_zephyr_executions',
    'Query test case execution statuses under a Zephyr Squad cycle name, optionally restricted to a Jira version ID.',
    z.looseObject({
      projectKey: z.string().describe('Jira Project Key, e.g. "CTV"'),
      cycleName: z.string().describe('Test Cycle name displayed on UI, e.g. "CTV-41311"'),
      versionId: z.string().describe('Optional Jira version ID, e.g. "30087"').optional(),
    }),
    ({ projectKey, cycleName, versionId }) => queryExecutions(projectKey, cycleName, versionId)
  );
  registerTool(
    'link_zephyr_execution_bug',
    'Add an existing Jira Bug to a specific Zephyr Squad execution without changing its status or step defects. Obtain executionId from query_zephyr_executions.',
    z.strictObject({
      issueKey: jiraIssueKey.describe('Jira Test issue key'),
      executionId: z.string().regex(/^[A-Za-z0-9_-]+$/)
        .describe('Specific execution ID returned by query_zephyr_executions'),
      bugKey: jiraIssueKey.describe('Existing Jira Bug issue key'),
    }),
    ({ issueKey, executionId, bugKey }) => linkZephyrExecutionBug(issueKey, executionId, bugKey)
  );
  registerTool(
    'update_zephyr_executions',
    'Batch update test case execution status (pass, fail, wip, blocked, unexecuted) in a test cycle by cycle name.',
    z.looseObject({
      projectKey: z.string().describe('Jira Project Key, e.g. "CTV"'),
      cycleName: z.string().describe('Test Cycle name displayed on UI, e.g. "CTV-41311"'),
      issueKeys: z.array(z.string()).describe('Array of Jira issue keys, e.g. ["CTV-41328", "CTV-41330"]'),
      // Publish canonical values while preserving the handler's case-insensitive input.
      status: z.string().describe('Target execution status').meta({ enum: Object.keys(STATUS_MAP) }),
    }),
    ({ projectKey, cycleName, issueKeys, status }) =>
      updateExecutions(projectKey, cycleName, issueKeys, status)
  );

  return server;
}

function isValidBearerToken(header, expectedToken) {
  const match = typeof header === 'string' ? header.match(/^Bearer\s+(.+)$/i) : null;
  if (!match) return false;
  const supplied = Buffer.from(match[1]);
  const expected = Buffer.from(expectedToken);
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

async function runHttpServer(env) {
  const token = env.MCP_HTTP_TOKEN;
  if (!token || Buffer.byteLength(token) < 32) {
    throw new Error('MCP_HTTP_TOKEN must be configured with at least 32 bytes for HTTP mode');
  }

  const port = Number(env.MCP_HTTP_PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid MCP_HTTP_PORT: ${env.MCP_HTTP_PORT}`);
  }

  const httpServer = http.createServer(async (req, res) => {
    const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (requestUrl.pathname === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    if (requestUrl.pathname !== '/mcp') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' });
      res.end();
      return;
    }
    if (!isValidBearerToken(req.headers.authorization, token)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' });
      res.end();
      return;
    }

    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
      res.once('close', () => {
        transport.close().catch((error) => console.error('MCP transport close failed:', error));
        server.close().catch((error) => console.error('MCP server close failed:', error));
      });
    } catch (error) {
      console.error('HTTP MCP request failed:', error);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Internal MCP server error' }));
      }
      transport.close().catch((closeError) => console.error('MCP transport close failed:', closeError));
      server.close().catch((closeError) => console.error('MCP server close failed:', closeError));
    }
  });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, '127.0.0.1', resolve);
  });
  console.error(`HTTP MCP server listening on http://127.0.0.1:${port}/mcp`);

  const shutdown = () => {
    httpServer.close((error) => {
      if (error) {
        console.error('HTTP MCP server shutdown failed:', error);
        process.exitCode = 1;
      }
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

async function run() {
  const env = getEnv();
  const mode = env.MCP_TRANSPORT || 'stdio';
  if (mode === 'http') {
    await runHttpServer(env);
    return;
  }
  if (mode !== 'stdio') {
    throw new Error(`Unsupported MCP_TRANSPORT: ${mode}`);
  }
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

run().catch((e) => {
  console.error('Fatal MCP Server error:', e);
  process.exit(1);
});