# private-atlassian-mcp

This MCP server connects Jira Cloud, Confluence Cloud, and Zephyr Squad Cloud. It uses Jira REST API for Jira issues, Confluence REST API for pages, and Zephyr Squad REST API for cycles, executions, and test steps. It is for **Zephyr Squad**, not Zephyr Scale.

## Requirements

- Node.js compatible with `@modelcontextprotocol/sdk` (Node.js 24+ recommended)
- Jira Cloud access to `cloud-cs.atlassian.net`
- Confluence Cloud access on the same host, with page and space permissions appropriate to the requested operations
- Zephyr Squad Cloud API credentials

## Install from GitHub Releases

Choose a deployment based on where Copilot will use the MCP:

| Scenario | Windows setup | Copilot configuration |
| -------- | ------------- | --------------------- |
| Local only | Start a local stdio process with `npx`; no VSIX required | Configure [local stdio](#local-stdio-configuration) in Windows |
| Remote only | Follow the [Remote-SSH deployment guide](./REMOTE-SSH-SETUP.md) | Configure [remote HTTP](./REMOTE-SSH-SETUP.md#3-configure-copilot-mcp-on-the-remote-host) on the SSH host; no local Copilot MCP entry is required |
| Local and remote | Use the same Windows server and SSH tunnel as remote-only | Configure [local HTTP](#local-http-configuration) in Windows and [remote HTTP](./REMOTE-SSH-SETUP.md#3-configure-copilot-mcp-on-the-remote-host) on the SSH host |

In both HTTP scenarios, the `private-atlassian-mcp-httpserver` VS Code extension
starts and monitors one HTTP server on Windows. The local and remote Copilot
clients connect to that same server through different URLs.
`private-atlassian-mcp-httpserver.serverDirectory` belongs in **local Windows
VS Code User Settings**, not in `mcp-config.json`.

### Run directly with npx (local stdio only)

**This setup is for local Copilot only.** Copilot launches the MCP process on
the same machine and communicates over stdio. This command does not start an
HTTP listener, so a Remote-SSH Copilot session cannot use it to connect back to
Windows. For that setup, follow the [Remote-SSH deployment guide](./REMOTE-SSH-SETUP.md).

Pass the versioned GitHub Release tarball URL to `npx`.
There is no separate install step or npm login. `npx` downloads the tarball and
dependencies into the npm cache; it does not install them under a fixed
`serverDirectory`. Store your credentials in a local [`.env` file](#configuration)
and set its path before starting the server. Replace `<release-tarball-url>`
with the download URL for `private-atlassian-mcp-<version>.tgz`:

```powershell
$env:MCP_ENV_FILE = 'C:\path\to\mcp-home\.env'
npx --yes '<release-tarball-url>'
```

### Install to a fixed directory for the VS Code extension

The companion VS Code extension does not search the `npx` cache. Install the
tarball to a fixed directory before [configuring the extension](./REMOTE-SSH-SETUP.md#1-prepare-the-windows-host).

Copy the `.tgz` download URL from
[GitHub Releases](https://github.com/wwilson414/private-atlassian-mcp/releases)
into `$packageUrl` below. New releases name this file `private-atlassian-mcp-<version>.tgz`.
No npm login is required:

```powershell
$packageUrl = '<release-tarball-url>'
$mcpHome = Join-Path $HOME '.copilot\mcp\private-atlassian-mcp'
$packageName = ([uri]$packageUrl).Segments[-1]
$package = Join-Path $HOME "Downloads\$packageName"
New-Item -ItemType Directory -Force -Path $mcpHome | Out-Null
Invoke-WebRequest $packageUrl -OutFile $package
npm install --prefix $mcpHome $package
```

`--prefix` is the install destination, not the `.tgz` path. After installation,
the MCP script is under
`$mcpHome\node_modules\@wwilson414\private-atlassian-mcp`; keep `.env` directly
in `$mcpHome` (alongside `node_modules`), not inside the package directory. If
migrating from a ZIP or source checkout, copy your existing `.env` there.
To upgrade, download a newer `.tgz`, run
`npm install --prefix $mcpHome $package` again, and restart the server.
If upgrading from the old npm package name, you can reuse your existing
`$mcpHome` and `.env`. Update any launcher or scheduled task that points into
the old package directory. If you also use the VS Code extension, follow its
[migration steps](./vscode-extension/README.md#migrate-from-a-previous-extension).

## Releases

Pushing a new tag in `v<major>.<minor>.<patch>` format runs CI on Ubuntu and
Windows. If both test jobs pass, CI creates a public GitHub Release with the npm
tarball and the companion VSIX:

- `private-atlassian-mcp-<version>.tgz`: the MCP server package.
- `private-atlassian-mcp-httpserver-v<version>.vsix`: the Windows VS Code extension that launches and monitors the MCP server in HTTP mode.

CI takes both versions from the tag. For every release, it builds the VSIX with
`vsce` from the extension source at that tag. It does not reuse a prebuilt VSIX
or publish to an npm registry. Branch pushes, pull requests, and manual CI runs
only run tests.

After committing the changes, push a new version tag:

```powershell
git push origin HEAD
git tag v1.0.1
git push origin v1.0.1
```

The generated VSIX is a separate release attachment, not a file committed to Git
or included in the npm tarball. The tarball also excludes `.env` and `node_modules`.

If the release job fails for a transient reason, rerun the failed jobs. If a
workflow fix is needed, push a new version tag on the fix; rerunning the old tag
still uses its original workflow.

## Development

Install dependencies and run the integration tests with mocked Atlassian responses:

```powershell
npm install
npm test
npm pack --dry-run
```

## Configuration

Create a `.env` file at the npm install prefix, or beside
`private-atlassian-mcp.js` when running from a source checkout:

```dotenv
JIRA_EMAIL=your-jira-email
JIRA_API_TOKEN=your-jira-api-token
USER_ACCOUNT_ID=your-atlassian-account-id
ZEPHYR_ACCESS_KEY=your-zephyr-access-key
ZEPHYR_SECRET_KEY=your-zephyr-secret-key
# Required only when using HTTP mode; generate a random value of at least 32 bytes.
MCP_HTTP_TOKEN=replace-with-a-random-secret-at-least-32-bytes
# Optional HTTP port; defaults to 3000.
MCP_HTTP_PORT=3000
```

For manual npm or npx launches, set `MCP_ENV_FILE` to the absolute path of this
file. The VS Code extension sets it automatically from `serverDirectory` when
that directory contains `.env`, unless the process already has `MCP_ENV_FILE`.
If explicitly set, the file must exist. Otherwise the server looks for `.env`
beside its script. You can also provide credentials entirely through environment
variables, which take precedence over file values. Do not commit credentials.

Confluence uses the same `JIRA_EMAIL` and `JIRA_API_TOKEN` as Jira; no additional credentials are required. The account must have the necessary Confluence access and space permissions.

All content written to Jira—summaries, descriptions, comments, and test steps—must be in English. The server does not translate or validate language.

## Running

From a terminal, run the installed command in stdio mode:

```powershell
$env:MCP_ENV_FILE = Join-Path $mcpHome '.env'
& (Join-Path $mcpHome 'node_modules\.bin\private-atlassian-mcp.cmd')
```

For a source checkout, run `node private-atlassian-mcp.js` after installing dependencies.

### HTTP mode for local and Remote-SSH Copilot

HTTP mode uses MCP Streamable HTTP and listens only on `127.0.0.1`.
Generate a random token and save it as `MCP_HTTP_TOKEN` in the Windows server's `.env`:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Use the [Windows VS Code extension](./REMOTE-SSH-SETUP.md#1-prepare-the-windows-host)
for automatic startup. To run the server manually **instead**, set
`MCP_TRANSPORT` and run the installed command:

```powershell
$env:MCP_ENV_FILE = Join-Path $mcpHome '.env'
$env:MCP_TRANSPORT = "http"
& (Join-Path $mcpHome 'node_modules\.bin\private-atlassian-mcp.cmd')
```

#### Local HTTP configuration

On Windows, merge this entry into the `mcpServers` object in the local Copilot
user configuration: `%COPILOT_HOME%\mcp-config.json` if `COPILOT_HOME` is set,
otherwise `%USERPROFILE%\.copilot\mcp-config.json`.

```json
{
  "mcpServers": {
    "private-atlassian-mcp": {
      "type": "http",
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer REPLACE_WITH_HTTP_TOKEN"
      }
    }
  }
}
```

Replace `REPLACE_WITH_HTTP_TOKEN` locally with the exact value of
`MCP_HTTP_TOKEN` in the Windows server's `.env`, keeping `Bearer ` before it.
This writes the token in plaintext: restrict access to the file, do not commit,
share, or sync it, and prefer an environment-variable reference such as
`Bearer ${MCP_HTTP_TOKEN}` if the local Copilot process can inherit that variable.
The server's `.env` is not automatically loaded by the Copilot client. HTTP
entries use `headers`, not `env.MCP_ENV_FILE`.

If you also use Copilot over SSH, keep this local entry and follow the
[remote deployment steps](./REMOTE-SSH-SETUP.md#2-configure-the-ssh-reverse-tunnel).

### Local stdio configuration

For the alternative stdio setup, add the server to the local Copilot user's
`%COPILOT_HOME%\mcp-config.json`, or `%USERPROFILE%\.copilot\mcp-config.json`
if `COPILOT_HOME` is unset. This starts a separate MCP process; it is not needed
when local Copilot uses the shared HTTP server:

```json
{
  "mcpServers": {
    "private-atlassian-mcp": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "--yes",
        "<release-tarball-url>"
      ],
      "env": {
        "MCP_ENV_FILE": "C:\\path\\to\\mcp-home\\.env"
      }
    }
  }
}
```

Replace `MCP_ENV_FILE` with your local `.env` path, not the credentials themselves.
Replace `<release-tarball-url>` with the `.tgz` URL from your chosen GitHub Release.
For a fixed install, use `"command": "node"` and set `args` to the installed
script path, for example
`["C:\\path\\to\\mcp-home\\node_modules\\@wwilson414\\private-atlassian-mcp\\private-atlassian-mcp.js"]`.
After saving, start the server from the MCP servers view or reload the VS Code window.

## Available tools

| Tool | Purpose | Required inputs |
|---|---|---|
| `search_confluence_pages` | Search pages using optional CQL conditions. Returns one page of results and `nextCursor`; repeat with the same CQL and cursor to fetch more. | None; optional `cql`, `cursor`, `limit` (1–100, default 25) |
| `get_confluence_page` | Read a page's storage-format body and current version. | `pageId` |
| `create_confluence_page` | Create a Page (default), Live Doc, Whiteboard, Database, Blog, Smart Link, or Folder. | `spaceId`, `title`; additional inputs depend on `type` (see below) |
| `update_confluence_page` | Replace a published page's title and body using its current version. | `pageId`, `title`, `body`, `version`; optional `message` |
| `query_jira_issues_by_labels` | List Jira issues of any type by labels, including their labels and statuses. Matches all labels by default; set `match` to `any` to match any label. Optionally filter by `projectKey`. | `labels`; optional `match`, `projectKey` |
| `query_jira_issues_by_creator` | List issues created by the Jira API authenticated account by default, including labels and statuses. Optionally specify another account and filter by project, issue type, and labels. | None; optional `creator` (account ID or `currentUser()`), `projectKey`, `issueType`, `labels`, `match` |
| `query_jira_project_versions` | List project version names and IDs, including release and archive status. | `projectKey` |
| `query_jira_bugs` | List a project's Bugs, including statuses and labels. | `projectKey` |
| `query_jira_bug` | Read a Bug's description, status, priority, assignee, labels, and affected versions; also the separate standard Description, severity, and detection stage for CTV. | `issueKey` |
| `create_jira_bug` | Create a Bug in a project. | `projectKey`, `summary`, `description`; optional `priority`, `assigneeAccountId`, `labels`, `affectedVersionIds` (required if the project requires Affects versions), and `severity`, `stageFound` (CTV only) |
| `update_jira_bug` | Update supplied Bug fields. | `issueKey` and at least one of `summary`, `description`, `standardDescription`, `priority`, `assigneeAccountId`, `labels`, `affectedVersionIds`, `severity` (CTV only), `stageFound` (CTV only) |
| `update_jira_bug_status` | Transition a Bug to a status available in its current workflow. | `issueKey`, `targetStatus` |
| `query_jira_test_issues` | List Jira issues of type `Test` in a project with their Jira statuses. | `projectKey` |
| `query_jira_active_sprint_tests` | List `Test` issues in a named active sprint. | `sprintName`; optional `projectKey` |
| `query_jira_story_test_cases` | List `Test` issues linked to a Story. | `storyKey` |
| `query_jira_story` | Read a Story's summary, description, status, priority, assignee, and linked issues. | `storyKey` |
| `create_jira_zephyr_test_case` | Create a Jira `Test` with Zephyr steps and optionally link it to a Story. | `summary`, `description`, `testSteps`, and at least one of `projectKey` or `storyKey` |
| `query_zephyr_test_steps` | List a Jira Test's Zephyr steps, including their IDs. | `issueKey` |
| `update_zephyr_test_step` | Replace an existing Zephyr step's action, data, and expected result. | `issueKey`, `stepId`, `step`, `data`, `expectedResult` |
| `delete_zephyr_test_step` | Delete a Zephyr step from a Jira Test. | `issueKey`, `stepId` |
| `create_zephyr_cycle_with_story_tests` | Create a cycle in a version and add all Story-linked tests as unexecuted executions. | `projectKey`, `versionId`, `cycleName`, `storyKey` |
| `create_zephyr_cycle_folder_with_tests` | Create a folder in an existing cycle and optionally add Jira Test issues as unexecuted executions. | `projectKey`, `versionId`, `cycleName`, `folderName`; optional `issueKeys`, `description` |
| `update_jira_test_status` | Transition Jira `Test` issues to a status available in their workflow. | `issueKeys`, `targetStatus` |
| `update_jira_labels` | Add or remove labels on any Jira issue, or replace its complete label list. `set` with an empty list clears all labels. | `issueKey`, `operation` (`add`, `remove`, or `set`), `labels` |
| `query_zephyr_executions` | List test execution statuses in a cycle. `versionId` can be supplied to narrow the lookup. | `projectKey`, `cycleName` |
| `link_zephyr_execution_bug` | Add an existing Jira Bug to one execution, preserving its other execution defects. | `issueKey`, `executionId`, `bugKey` |
| `update_zephyr_executions` | Update executions in a cycle. | `projectKey`, `cycleName`, `issueKeys`, `status` |

Zephyr execution status values are `pass`, `fail`, `wip`, `blocked`, and `unexecuted`.

Use `create_zephyr_cycle_folder_with_tests` with the cycle's version ID (use `-1` for Unscheduled). Omit `issueKeys` or pass an empty array to create an empty folder. To add tests, supply Jira `Test` issue keys from the same project. The tool rejects an existing folder with the same name in the cycle. If Zephyr acknowledges creation without an ID, the tool checks the cycle's folder list before adding any tests. If adding tests fails, the error includes the created folder ID so you can inspect it before retrying.

To link a Bug, first use `query_zephyr_executions` to find the execution ID for the desired Test and cycle, then call `link_zephyr_execution_bug`. This links at execution level, not step level, and does not change the execution status. Existing execution defects are read and retained; avoid concurrent edits to the same execution because Zephyr updates the complete defect list.

Confluence page and space IDs are numeric strings. A page returned by `get_confluence_page` includes its `spaceId`. Page bodies use [Confluence storage format](https://confluence.atlassian.com/doc/confluence-storage-format-790796544.html), not Markdown. Updates replace the entire title and body: first read the page and pass its `version.number` as `version`. A concurrent update causes an error; reread and reconcile before retrying. Confluence may also merge an update into an existing draft or override a significantly diverged draft.

For `create_confluence_page`, omit `type` for a Page, or specify one of the following:

| `type` | Additional inputs |
| --- | --- |
| `page` | `body` required; `parentId` optional |
| `live_doc` | `body` required; `parentId` optional |
| `blog` | `body` required; `parentId` not supported |
| `whiteboard` | `parentId`, `templateKey`, and `locale` optional |
| `database` | `parentId` optional |
| `smart_link` | `embedUrl` required; `parentId` optional |
| `folder` | `parentId` optional |

`body` is storage-format markup; Pages, Live Docs, and Blogs are created published. Whiteboards and databases are created without content, unless a whiteboard template is specified. The search, read, and update tools remain page-specific. Slides creation is not supported because an official public creation API has not been identified. Creating each content type requires the corresponding Confluence space permissions.

For example, query Tests created by the account used to authenticate Jira API requests that match the label `multiview`:

```json
{
  "issueType": "Test",
  "labels": ["multiview"]
}
```

Omit `creator` or set it to `currentUser()` to use the Jira API authenticated account, which may differ from the MCP client user. Supply an Atlassian account ID to query another creator. Jira label search can match different casing; check the returned `labels` values before making a case-sensitive change.

### Jira Bugs

Use `query_jira_bugs` for all Bugs in a project, or `query_jira_bug` for a single Bug. The detail response includes both a plain-text `description` and the original `descriptionDocument` in Atlassian Document Format.

Create and edit tools accept plain-text descriptions; separate lines become Jira paragraphs. Include reproduction steps and expected and actual results when relevant. Updating a description replaces the entire document and its formatting; omit it to preserve the existing document. Updating `labels` replaces the complete list; `[]` clears it. Set `assigneeAccountId` to an Atlassian account ID or `null` to unassign. Priority is specified by its Jira name. Project-specific required fields, permissions, and workflow rules are enforced by Jira and may prevent an operation.

To explicitly edit Jira's standard Description, pass `standardDescription` to `update_jira_bug`. Outside CTV, `description` already targets the standard field, so supply only one of the two inputs.

For **Affects versions** (not Fix versions), call `query_jira_project_versions` with the Bug's project key, then pass the matching version IDs as strings, for example `"affectedVersionIds": ["301", "302"]`. Supply at least one ID when the project requires this field. On edit, omit `affectedVersionIds` to keep the current values, or set it to `[]` to clear them if Jira permits. `query_jira_bug` returns the current IDs and names in `affectedVersions`.

Status changes use the Bug's currently available workflow transitions. If a target is unavailable, the error lists available statuses. If creation returns an error saying that the key or ID is missing, check Jira before retrying to avoid duplicates.

#### CTV Bug fields

For project `CTV`, the existing `description` input writes to the custom **Bug Description** field. The CTV Bug create screen does not offer Jira's standard **Description**. To set it after creation, call `update_jira_bug` with `standardDescription` alone to leave **Bug Description** unchanged, or pass both inputs to update both fields. Use this template in English for **Bug Description**; fill in the applicable details and mark unavailable details as `N/A`:

```text
Preconditions:
- Set-up (platform/device/model, clients/sessions):
- Software versions:
- Configuration (non-default):
- Tools or webpages:
Steps to reproduce:
1.
Reproducibility (e.g. 3/5 attempts):
Expected results:
Actual results (observations, relevant timestamps):
Notes (impact or other useful observations):
Reproduced in previous component/version:
Core file location:
Attachments/evidence (logs, traces, screenshots, configuration):
```

The MCP publishes this template in both the create and update Bug tool schemas. It is guidance, not server-side validation. For a CTV Bug, `description` and `descriptionDocument` still fall back to the standard field if Bug Description is unset. `standardDescription` and `standardDescriptionDocument` always refer to Jira's standard field.

| Input | Jira field | Accepted values |
| --- | --- | --- |
| `severity` | Severity (migrated 2) | `Critical Impact/System Down`, `Significant Impact`, `Normal/Minor Impact`, `Negligible Impact` |
| `stageFound` | Stage the bug was found | `Development`, `Customer Lab`, `Production` |

Omit `severity` or `stageFound` to let Jira apply its configured default on create or preserve its current value on edit. The known defaults are `Normal/Minor Impact` and `Development`. Supply an `affectedVersionIds` entry for the affected CTV version when creating a Bug.

## Tool schemas and authoring templates

Every tool publishes an `inputSchema` through the MCP `tools/list` method. The server registers tools with `McpServer.registerTool` and validates arguments with Zod and tool-specific checks. MCP clients and agents should use those live schemas as the machine-readable contract; the server source is the source of truth. For example, the creation tool accepts:

```json
{
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "storyKey": {
      "type": "string",
      "minLength": 1,
      "pattern": "^[A-Za-z][A-Za-z0-9_]*-\\d+$"
    },
    "projectKey": {
      "type": "string",
      "minLength": 1,
      "pattern": "^[A-Za-z][A-Za-z0-9_]*$"
    },
    "summary": {
      "type": "string",
      "minLength": 1
    },
    "description": {
      "type": "string",
      "minLength": 1
    },
    "testSteps": {
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "step": { "type": "string", "minLength": 1 },
          "data": { "type": "string" },
          "expectedResult": { "type": "string", "minLength": 1 }
        },
        "required": ["step", "expectedResult"]
      }
    }
  },
  "required": ["summary", "description", "testSteps"],
  "anyOf": [
    { "required": ["projectKey"] },
    { "required": ["storyKey"] }
  ]
}
```

### Jira Test format

The creation tool sets the Jira issue type to `Test`. Supply `projectKey` to create a Test without a Story link. Supply `storyKey` only when a Story link is requested; the Test defaults to the Story's project, or can use a different `projectKey`. Supply a concise summary and a plain-text description; the server converts each description line into a Jira paragraph. The sections below are suggestions only: include or omit them as appropriate.

```text
Summary: [<feature or area>] <behavior being verified>

Description:
Objective: <what this test verifies>
Preconditions:
- <required setup or account state>
Notes:
- <relevant scope, constraints, or cleanup>
```

Keep step-by-step actions and their expected results in `testSteps`, rather than burying them in the description. The Jira description is a plain string, not Atlassian Document Format; the server constructs the Jira document payload.

### Zephyr Squad test details steps

Provide steps in execution order. Each step should describe one action and a result that can be observed. `data` is optional and may be an empty string. The MCP field `expectedResult` is sent to Zephyr Squad as its `result` field.

```json
{
  "testSteps": [
    {
      "step": "<one action to perform>",
      "data": "<input values or setup for this action>",
      "expectedResult": "<observable expected outcome>"
    },
    {
      "step": "<next action to perform>",
      "data": "",
      "expectedResult": "<observable expected outcome>"
    }
  ]
}
```

The creation tool returns Zephyr step outcomes under `zephyrTestDetails`:

```json
{
  "zephyrTestDetails": {
    "stepCount": 1,
    "steps": [
      {
        "index": 1,
        "id": "<Zephyr step ID>",
        "success": true
      }
    ]
  }
}
```

## Creating a Jira Test with Zephyr steps

A Zephyr Squad test case consists of a Jira issue of type `Test` and Zephyr test-step records. The creation tool:

1. Resolves the target project from `projectKey`, or, if a `storyKey` is supplied, from the Story's project when `projectKey` is omitted.
2. Creates a Jira `Test` issue with the supplied summary and description.
3. If `storyKey` is supplied, links the new test to the Story using the Jira `Test Case` issue-link type.
4. Creates each Zephyr step with `step`, optional `data`, and `expectedResult` (mapped to Zephyr's `result` field).

At least one step is required. Example tool input:

```json
{
  "projectKey": "CTV",
  "summary": "Verify Scaled Tile search",
  "description": "Verify that an operator can search for Scaled Tiles.",
  "testSteps": [
    {
      "step": "Open the Scaled Tile search UI and enter a known search value.",
      "data": "Use a value present in the test dataset.",
      "expectedResult": "Only matching Scaled Tiles are displayed."
    }
  ]
}
```

The creation operation spans Jira and Zephyr and is not transactional. If linking or step creation fails after the Jira issue is created, the result includes the issue key and per-step outcomes. Inspect that result before retrying to avoid duplicate issues or steps.

## Updating an existing Zephyr step

First call `query_zephyr_test_steps` with the Jira Test issue key to get its Zephyr step IDs and current values. Then call `update_zephyr_test_step` with the issue key, the selected `stepId`, and the complete replacement values for `step`, `data`, and `expectedResult`. Supply an empty string for `data` when the step has no test data. The tool verifies that the Jira issue is a `Test` before sending the Zephyr update.

To delete a step, call `delete_zephyr_test_step` with the Jira Test issue key and step ID. This deletes only the Zephyr step, not the Jira issue.

## API behavior

- Jira issue search uses Jira REST API v3 and cursor pagination.
- Zephyr Squad requests use JWT/QSH authentication via `@atlassian/atlassian-jwt`.
- HTTP requests use the `/connect/public/rest/api/1.0` base path; QSH canonicalization removes the gateway's `/connect` prefix.
- Cycle lookup uses the project and `versionId`; execution search pages at 50 records per request.
- Zephyr API errors are returned explicitly by MCP tools.

## Validation

Check JavaScript syntax with:

```powershell
node --check private-atlassian-mcp.js
```
