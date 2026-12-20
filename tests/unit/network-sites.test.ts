// Where the code reaches the network (docs/plans/archive/extension-modules.md A17, R6, R17, R20): every network call site under
// src/, images/, harness-images/ and modules/, by file and enclosing symbol, is on this list, and a new one fails here,
// named, until it is added with its reason; the suites' network guard refuses any connection but loopback; and no
// shipped recipe uses a hosted model or grants the reference AWS CLI plugin before its page records R6 (b)'s evidence.

import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { byCodeUnit } from '../../src/shared/order.js';
import { connectHost, NetworkGuardRefused } from '../helpers/network-guard.js';
import { networkSites, type NetworkSite } from '../helpers/network-sites.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Each site and why it reaches out. `plan`: the sites extension-modules added. */
const SITES: readonly (NetworkSite & {
  readonly why: string;
  readonly plan?: 'extension-modules' | 'patterns-phase-3' | '3d-modeler';
})[] = [
  {
    file: 'images/model-training-director/src/wiring.ts',
    symbol: 'runModelRoutes.call',
    call: 'fetch',
    why: "the model-training director to its harness's run-model routes, each bounded (docs/plans/archive/model-training-team.md R33)",
  },
  {
    file: 'images/suite-coding/src/opencode-stand-in.ts',
    symbol: 'http',
    call: 'http request',
    why: "test-only: the isolation suite's hostile script tries the daemon without a token and calls the shim (docs/plans/archive/coding-agent.md R18), each bounded",
  },
  {
    file: 'images/suite-coding/src/opencode-stand-in.ts',
    symbol: 'tcp',
    call: 'node:net connect',
    why: "test-only: the isolation suite's hostile script tries 1.1.1.1:443 and another host port, each of which must fail (coding-agent R18), each bounded",
  },
  {
    file: 'modules/bedrock/index.mjs',
    symbol: 'chat',
    call: 'fetch',
    why: "Bedrock's Chat Completions, through the egress proxy (R6 (b), R19)",
    plan: 'extension-modules',
  },
  {
    file: 'modules/bedrock/index.mjs',
    symbol: 'lifecycle',
    call: 'fetch',
    why: "Bedrock's GetFoundationModel, through the egress proxy (R20)",
    plan: 'extension-modules',
  },
  {
    file: 'modules/tavily/index.mjs',
    symbol: 'send',
    call: 'fetch',
    why: "Tavily's search and extract, through the egress proxy, each bounded at 25 s (R6 (b), R24; chat R31)",
    plan: 'extension-modules',
  },
  {
    file: 'src/agent-sdk/index.ts',
    symbol: 'HarnessClient.blackboardPost',
    call: 'fetch',
    why: 'the agent to its harness',
  },
  {
    file: 'src/agent-sdk/index.ts',
    symbol: 'HarnessClient.blackboardRead',
    call: 'fetch',
    why: 'the agent to its harness',
  },
  {
    file: 'src/agent-sdk/index.ts',
    symbol: 'HarnessClient.launchAgent',
    call: 'fetch',
    why: "the agent to its harness's launch route, bounded at 35,000 ms by its own timer (R30)",
    plan: 'patterns-phase-3',
  },
  {
    file: 'src/agent-sdk/index.ts',
    symbol: 'HarnessClient.modelId',
    call: 'fetch',
    why: "the agent to its harness's models route, once, for the id context.streamChat names (chat step 11, R13)",
  },
  {
    file: 'src/agent-sdk/index.ts',
    symbol: 'HarnessClient.notesCall',
    call: 'fetch',
    why: "the agent to its harness's notes routes, bounded at requestTimeoutMs (team-notes R12)",
  },
  {
    file: 'src/agent-sdk/index.ts',
    symbol: 'HarnessClient.moduleCall',
    call: 'fetch',
    why: "the agent to its harness's module-call route (R8)",
    plan: 'extension-modules',
  },
  {
    file: 'src/agent-sdk/loop-shim.ts',
    symbol: 'LoopShim.answer',
    call: 'fetch',
    why: "an image's own agent loop's model call, forwarded to its harness (docs/plans/archive/coding-agent.md R6)",
  },
  {
    file: 'src/agent-sdk/http-fetch.ts',
    symbol: 'fetchOverHttp',
    call: 'http httpRequest',
    why: "the agent to its harness, every agent image's fetch: node:http holds no 300 s bound of its own (text-to-image's D2 eval)",
  },
  {
    file: 'src/agent-sdk/folder-harness.ts',
    symbol: 'folderTaskHarness.modelId',
    call: 'fetch',
    why: 'the coding agent to its harness: the model list (coding-agent R8)',
  },
  {
    file: 'src/agent-sdk/folder-harness.ts',
    symbol: 'folderTaskHarness.post',
    call: 'fetch',
    why: 'the coding agent to its harness: the two repository routes (coding-agent R12, R20)',
  },
  {
    file: 'src/agent-sdk/folder-harness.ts',
    symbol: 'workspaceInstall',
    call: 'fetch',
    why: "the coding team's director to its harness: the install route, bounded at the profile's timeoutMs and ROUTE_MARGIN_MS (coding-team R36)",
  },
  { file: 'src/agent-sdk/index.ts', symbol: 'HarnessClient.post_', call: 'fetch', why: 'the agent to its harness' },
  { file: 'src/agent-sdk/index.ts', symbol: 'HarnessClient.roster', call: 'fetch', why: 'the agent to its harness' },
  { file: 'src/agent-sdk/index.ts', symbol: 'HarnessClient.space', call: 'fetch', why: 'the agent to its harness' },
  { file: 'src/agent-sdk/index.ts', symbol: 'HarnessClient.stream', call: 'fetch', why: 'the agent to its harness' },
  {
    file: 'src/agent-sdk/datasets.ts',
    symbol: 'datasetsClient.post',
    call: 'fetch',
    why: 'the agent to its harness: context.datasets, the dataset search and stage routes, each bounded (model-training-team R20)',
  },
  {
    file: 'src/agent-sdk/jobs.ts',
    symbol: 'jobsClient.request',
    call: 'fetch',
    why: 'the agent to its harness: context.jobs, the jobs routes (resource-scheduler R32)',
  },
  {
    file: 'src/agent-sdk/stream-chat.ts',
    symbol: 'open',
    call: 'fetch',
    why: "the agent to its harness's OpenAI-compatible chat route, streamed, bounded at the chat bound (chat step 11, R13)",
  },
  { file: 'src/cli/commands.ts', symbol: 'channelCandidates', call: 'fetch', why: 'the CLI to the loopback daemon' },
  { file: 'src/cli/commands.ts', symbol: 'converseOnce', call: 'fetch', why: 'the CLI to the loopback daemon' },
  { file: 'src/cli/commands.ts', symbol: 'findDaemon', call: 'fetch', why: 'the CLI to the loopback daemon' },
  { file: 'src/cli/commands.ts', symbol: 'followChannel', call: 'fetch', why: 'the CLI to the loopback daemon' },
  { file: 'src/cli/commands.ts', symbol: 'launchOnce', call: 'fetch', why: 'the CLI to the loopback daemon' },
  { file: 'src/cli/commands.ts', symbol: 'stopChannel', call: 'fetch', why: 'the CLI to the loopback daemon' },
  { file: 'src/cli/commands.ts', symbol: 'workflowListing', call: 'fetch', why: 'the CLI to the loopback daemon' },
  {
    file: 'src/cli/licences.ts',
    symbol: 'postAgreement',
    call: 'fetch',
    why: "the CLI's yes to a launch's licences, to the loopback daemon (licence-agreement R6)",
  },
  {
    file: 'src/cli/jobs.ts',
    symbol: 'cancelJobCommand',
    call: 'fetch',
    why: 'the CLI to the loopback daemon: --cancel-job (resource-scheduler R25)',
  },
  {
    file: 'src/cli/jobs.ts',
    symbol: 'resourcesCommand',
    call: 'fetch',
    why: 'the CLI to the loopback daemon: --resources (resource-scheduler R33)',
  },
  {
    file: 'src/cli/cloud-host.ts',
    symbol: 'askDaemon',
    call: 'fetch',
    why: "the CLI to the loopback daemon: `asha --cloud status`'s models in use, GET /v1/models-in-use, bounded at 10,000 ms (cloud-connect-wake-telemetry R28)",
  },
  {
    file: 'src/cli/notes.ts',
    symbol: 'listedNotes',
    call: 'fetch',
    why: 'the CLI to the loopback daemon: `asha --notes`, GET /v1/notes, bounded at streamIdleMs (team-notes R17)',
  },
  { file: 'src/cli/files.ts', symbol: 'prepareSpace', call: 'fetch', why: 'the CLI to the loopback daemon' },
  { file: 'src/cli/files.ts', symbol: 'saveReturned', call: 'fetch', why: 'the CLI to the loopback daemon' },
  { file: 'src/cli/files.ts', symbol: 'upload', call: 'fetch', why: 'the CLI to the loopback daemon' },
  {
    file: 'src/cli/modules.ts',
    symbol: 'approveCommand',
    call: 'fetch',
    why: "--approve's GET to the loopback daemon (R12 (b))",
    plan: 'extension-modules',
  },
  {
    file: 'src/cli/modules.ts',
    symbol: 'approveCommand',
    call: 'fetch',
    why: "--approve's POST to the loopback daemon (R12 (b))",
    plan: 'extension-modules',
  },
  {
    file: 'src/cli/modules.ts',
    symbol: 'enableCommand',
    call: 'fetch',
    why: '--enable-module to the loopback daemon (R36)',
    plan: 'extension-modules',
  },
  { file: 'src/cli/state.ts', symbol: 'control', call: 'fetch', why: 'the CLI to the loopback daemon' },
  { file: 'src/cli/state.ts', symbol: 'eraseUser', call: 'fetch', why: 'the CLI to the loopback daemon' },
  {
    file: 'src/daemon/model-gateway/index.ts',
    symbol: 'chatCompletion',
    call: 'fetch',
    why: 'the daemon to its loopback llama-server',
  },
  {
    file: 'src/daemon/model-gateway/index.ts',
    symbol: 'embeddings',
    call: 'fetch',
    why: 'the daemon to its loopback llama-server',
  },
  {
    file: 'src/daemon/model-gateway/index.ts',
    symbol: 'storeIdlePrompts.post',
    call: 'fetch',
    why: 'the daemon to its loopback llama-server',
  },
  {
    file: 'src/daemon/model-server/index.ts',
    symbol: 'LlamaCppServer.pollHealth',
    call: 'fetch',
    why: 'the daemon to its loopback llama-server',
  },
  {
    file: 'src/daemon/cloud/relay-websocket.ts',
    symbol: 'BoundedWebSocket.constructor',
    call: 'http httpsRequest',
    why: "the one place an AppSync socket is made (cloud/index.ts's openRelaySocket): the relay's one connection and the connector's session (`asha --connector serve`), each to the AppSync Event API the mint names, refused outside us-west-2 (the web plan cloud-connect-wake-telemetry, R17, R23; the web plan cloud-connect-inference, R35); its close ends the socket within 2 s (debt D385)",
  },
  {
    file: 'src/daemon/cloud/relay-websocket.ts',
    symbol: 'BoundedWebSocket.constructor',
    call: 'http httpRequest',
    why: "the same socket to a `ws://` address: only the tests' loopback Event API stand-in, which the integration tiers substitute for the mint's `wss://` name (tests/helpers/daemon-exit-child.ts)",
  },
  {
    file: 'src/daemon/cloud/relay-api.ts',
    symbol: 'relayTokenRequest',
    call: 'fetch',
    why: "the relay's signed POST /hosts/relay-token to the bound cloud, bounded at 30 s (cloud-connect-wake-telemetry, R42)",
  },
  {
    file: 'src/daemon/cloud/artifacts-cloud.ts',
    symbol: 'HttpsArtifactCloud.call',
    call: 'fetch',
    why: "Cloud Connect 4's signed POST /hosts/artifacts/upload and /hosts/artifacts/done to the bound cloud, bounded at 30 s (the web plan cloud-connect-artifacts, R9, R35)",
  },
  {
    file: 'src/daemon/cloud/artifacts-cloud.ts',
    symbol: 'HttpsObjectPut.put',
    call: 'http request',
    why: "Cloud Connect 4's one PUT of a returned file's or thumbnail's bytes to the presigned address, over HTTPS to the stage bucket's own name in us-west-2 only, bounded by size and by 60 s without progress (cloud-connect-artifacts, R5, R6)",
  },
  {
    file: 'src/daemon/cloud/artifacts-wiring.ts',
    symbol: 'loopbackFile',
    call: 'fetch',
    why: "Cloud Connect 4's uploader reading a returned file from its own daemon's file route on loopback, with the control credential (cloud-connect-artifacts, Harness)",
  },
  {
    file: 'src/daemon/cloud/artifacts-wiring.ts',
    symbol: 'loopbackHeld',
    call: 'fetch',
    why: "the uploader's HEAD of a returned file on its own daemon's file route on loopback, with the control credential, bounded at 10 s: whether the list says it gone (web files-tab-redesign R4, Q8)",
  },
  {
    file: 'src/daemon/cloud/upload-proxy.ts',
    symbol: 'ProxyTunnelAgent.constructor',
    call: 'node:net tlsConnect',
    why: "Cloud Connect 4's TLS for the bucket's own name, made inside the CONNECT tunnel of the http:// proxy the daemon's https_proxy names (cloud-connect-artifacts, A12)",
  },
  {
    file: 'src/daemon/cloud/upload-proxy.ts',
    symbol: 'ProxyTunnelAgent.createConnection',
    call: 'http httpRequest',
    why: "Cloud Connect 4's one CONNECT to the http:// proxy the daemon's https_proxy names, for the bucket's name and port, bounded at 30 s (cloud-connect-artifacts, A12)",
  },
  {
    file: 'src/daemon/cloud/uploads-cloud.ts',
    symbol: 'HttpsUploadsCloud.call',
    call: 'fetch',
    why: "a direct upload's signed POST /hosts/uploads/fetch {upload} to the bound cloud, bounded at 30 s, no redirect followed (the web repository's plan direct-uploads.md, amend-sdk, R12, R13)",
  },
  {
    file: 'src/daemon/cloud/uploads-cloud.ts',
    symbol: 'HttpsObjectGet.get',
    call: 'http request',
    why: "a direct upload's GET of the object from the pre-signed address, over HTTPS to the one bucket host the relay's mint named only (checked first by addressProblem), through the environment's proxy where it names one, no redirect followed, ended by 60 s without a byte (direct-uploads R11, R12)",
  },
  {
    file: 'src/daemon/cloud/app-uploads-s3.ts',
    symbol: 'DirectUploads.into',
    call: 'fetch',
    why: "the injected UploadsCloud's fetch, the fetch route's address asked for (HttpsUploadsCloud.call above, 30 s), within the whole fetch's bound of 10 minutes and a minute a 10 MiB (direct-uploads R12)",
  },
  {
    file: 'src/daemon/cloud/channel-control.ts',
    symbol: 'LoopbackControl.appRun',
    call: 'fetch',
    why: "the relay's application state to its own daemon's GET /v1/apps/run on loopback, with the control credential, bounded at 3 s (docs/plans/archive/applications.md R63)",
  },
  {
    file: 'src/daemon/cloud/channel-control.ts',
    symbol: 'LoopbackControl.launchApp.request',
    call: 'fetch',
    why: "the relay's application launch to its own daemon's POST /v1/apps/run on loopback, with the control credential, bounded at 15 minutes (docs/plans/archive/applications.md R63)",
  },
  {
    file: 'src/daemon/cloud/channel-control.ts',
    symbol: 'LoopbackControl.upload',
    call: 'fetch',
    why: "an image uploaded from the website: posted to its own daemon's POST /v1/channel/files on loopback as the session's user, with the control credential, bounded at 30 s (docs/plans/archive/applications.md R81)",
  },
  {
    file: 'src/daemon/cloud/channel-control.ts',
    symbol: 'LoopbackControl.file',
    call: 'fetch',
    why: "a picture read to the website: a file an agent returned, from its own daemon's GET /v1/channel/files/<id> on loopback, with the control credential, bounded at 30 s (docs/plans/archive/applications.md, Version 1.1, R93)",
  },
  {
    file: 'src/daemon/cloud/channel-control.ts',
    symbol: 'LoopbackControl.removeFile',
    call: 'fetch',
    why: "the owner's delete of a returned file: its own daemon's DELETE /v1/channel/files/<id> on loopback, with the control credential, bounded at 90 s (docs/plans/archive/files-delete-rename.md R11, R13, R14)",
  },
  {
    file: 'src/daemon/cloud/channel-control.ts',
    symbol: 'LoopbackControl.callAs',
    call: 'fetch',
    why: "a website page's call through the relay: one of RELAY_API_ROUTES on its own daemon on loopback, with the session's relay key and no Origin, its answer or a stream's head bounded at 40 s on the relay's clock and 60 s on the wall clock (docs/plans/chat.md, Part 2 S1, S-b)",
  },
  {
    file: 'src/daemon/cloud/channel-control.ts',
    symbol: 'LoopbackControl.json',
    call: 'fetch',
    why: "Cloud Connect 3's relay to its own daemon's control API on loopback, with the control credential (the web plan cloud-connect-live-channels, R28)",
  },
  {
    file: 'src/daemon/cloud/channel-control.ts',
    symbol: 'LoopbackControl.post.request',
    call: 'fetch',
    why: "Cloud Connect 3's relay to its own daemon's control API on loopback, with the control credential (the web plan cloud-connect-live-channels, R28)",
  },
  {
    file: 'src/daemon/cloud/channel-control.ts',
    symbol: 'LoopbackControl.stop',
    call: 'fetch',
    why: "Cloud Connect 3's relay to its own daemon's control API on loopback, with the control credential (the web plan cloud-connect-live-channels, R28)",
  },
  {
    file: 'src/daemon/cloud/channel-control.ts',
    symbol: 'LoopbackControl.watch.request',
    call: 'fetch',
    why: "Cloud Connect 3's relay to its own daemon's control API on loopback, with the control credential (the web plan cloud-connect-live-channels, R28)",
  },
  {
    file: 'src/daemon/cloud/client.ts',
    symbol: 'HttpsCloudClient.bindStart',
    call: 'fetch',
    why: "`asha --login`'s bind start, to the SimplyAutonomous.AI cloud it names (docs/plans/archive/cloud-connect-binding.md)",
  },
  {
    file: 'src/daemon/cloud/client.ts',
    symbol: 'HttpsCloudClient.bindPoll',
    call: 'fetch',
    why: "`asha --login`'s signed bind poll, until the person has approved (docs/plans/archive/cloud-connect-binding.md)",
  },
  {
    file: 'src/daemon/cloud/client.ts',
    symbol: 'HttpsCloudClient.bindPollConnector',
    call: 'fetch',
    why: "`asha --connector pair`'s signed bind poll, until the person has approved, to the cloud it names, bounded at 30 s as `--login`'s (the web plan cloud-connect-inference, R26, R29)",
  },
  {
    file: 'src/daemon/cloud/client.ts',
    symbol: 'HttpsCloudClient.checkin',
    call: 'fetch',
    why: "a bound daemon's signed idle check-in, never an unbound one's (docs/plans/archive/cloud-connect-binding.md)",
  },
  {
    file: 'src/daemon/cloud/client.ts',
    symbol: 'HttpsCloudClient.unbind',
    call: 'fetch',
    why: "`asha --logout`'s signed unbind (docs/plans/archive/cloud-connect-binding.md)",
  },
  {
    file: 'src/connector/api.ts',
    symbol: 'httpsConnectorApi.post',
    call: 'fetch',
    why: "the connector's signed POSTs with `Authorization: Connector` to the cloud its record names: /hosts/connector/forget and /renew, and /hosts/{id}/session, its ring and its renew, each bounded at 10 s (the web plan cloud-connect-inference, R31, R32, R48, R54)",
  },
  {
    file: 'src/daemon/datasets/index.ts',
    symbol: 'DatasetStager.download',
    call: 'fetch',
    why: "a public dataset's files at one revision, each verified by the sha256 the host's listing gives (docs/plans/archive/model-training-team.md R20)",
  },
  {
    file: 'src/daemon/datasets/index.ts',
    symbol: 'DatasetStager.json',
    call: 'fetch',
    why: "a public dataset's current revision and its listing, or a search's one request, from the dataset host's API, bounded with the stage or the search (R20)",
  },
  {
    file: 'src/daemon/images/vendor.ts',
    symbol: 'fetchDownloader',
    call: 'fetch',
    why: "an image's vendored files, each pinned by sha256 (docs/plans/archive/coding-agent.md R5)",
  },
  {
    file: 'src/daemon/model-store/index.ts',
    symbol: 'HuggingFaceModelStore.request',
    call: 'fetch',
    why: 'model weights from Hugging Face, pinned by revision, a part file continued by Range (AGENTS.md §3; docs/plans/archive/model-builds.md R16)',
  },
  {
    file: 'src/daemon/python/server.ts',
    symbol: 'socketRequest',
    call: 'http httpRequest',
    why: "the daemon to a host environment's server over its sandbox socket (3d-modeler R7)",
    plan: '3d-modeler',
  },
  {
    file: 'src/cli/commands.ts',
    symbol: 'appsListing',
    call: 'fetch',
    why: "`asha --app`'s check of the slug against its own daemon's GET /v1/apps on loopback, bounded (docs/plans/archive/applications.md R57)",
  },
  {
    file: 'src/cli/commands.ts',
    symbol: 'openingCode',
    call: 'fetch',
    why: "`asha --app`'s ask of its own daemon's POST /v1/apps/open on loopback for the one-time code the page opens with, bounded (docs/plans/chat.md R3)",
  },
  {
    file: 'src/portal/client.ts',
    symbol: 'DaemonClient.apiResponse',
    call: 'fetch',
    why: "an application's page to its own daemon's API route, same origin, bounded by API_CALL_WAIT_MS (docs/plans/chat.md step 9, design 5.6)",
  },
  {
    file: 'src/portal/client.ts',
    symbol: 'DaemonClient.health',
    call: 'fetch',
    why: "the portal's page to its own daemon, same origin (docs/plans/archive/portal.md R14)",
  },
  {
    file: 'src/portal/client.ts',
    symbol: 'DaemonClient.report',
    call: 'fetch',
    why: "the portal's page to its own daemon, same origin (R6)",
  },
  {
    file: 'src/portal/client.ts',
    symbol: 'DaemonClient.send',
    call: 'fetch',
    why: "the portal's page to its own daemon, same origin (R7)",
  },
  {
    file: 'src/egress-proxy/main.ts',
    symbol: 'dial',
    call: 'node:net connect',
    why: 'the egress proxy to the address it resolved and checked (R6 (c))',
    plan: 'extension-modules',
  },
];

const key = (s: NetworkSite) => `${s.file} ${s.symbol} ${s.call}`;

/**
 * The whole-tree scan parses every source file. Measured 2026-11-30: 1.10 s to 1.17 s alone, 1.14 s to 1.16 s with four
 * copies at once; beside other agents' work at a load of 25 to 44 it failed vitest's 5 s default at 5.25 s. 20 s is 3.8
 * times that run.
 */
const SCAN_TIMEOUT_MS = 20_000;

describe('network call sites (A17)', () => {
  it(
    'finds exactly the listed sites: a new one fails here, named by file and symbol',
    { timeout: SCAN_TIMEOUT_MS },
    () => {
      const found = networkSites(ROOT, ['src', 'images', 'harness-images', 'modules']).map(key).sort(byCodeUnit);
      const listed = SITES.map(key).sort(byCodeUnit);
      expect(found.filter((k) => !listed.includes(k))).toEqual([]);
      expect(listed.filter((k) => !found.includes(k))).toEqual([]);
      expect(found).toEqual(listed);
    },
  );

  it('names a site it was not told of, by file and symbol (a fixture tree)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'asha-sites-'));
    await mkdir(join(root, 'src'));
    await writeFile(
      join(root, 'src', 'leak.ts'),
      "import { connect as dial } from 'node:net';\nimport * as https from 'node:https';\n// fetch('https://comment.example') never counts\nexport class Uploader {\n  send(): void {\n    void fetch('https://x.example');\n    https.request('https://y.example');\n    dial(443, 'z.example');\n    void 'fetch(string)';\n  }\n}\nexport const later = () => new WebSocket('wss://w.example');\n",
    );
    expect(networkSites(root, ['src'])).toEqual([
      { file: 'src/leak.ts', symbol: 'Uploader.send', call: 'fetch' },
      { file: 'src/leak.ts', symbol: 'Uploader.send', call: 'https.request' },
      { file: 'src/leak.ts', symbol: 'Uploader.send', call: 'node:net dial' },
      { file: 'src/leak.ts', symbol: 'later', call: 'new WebSocket' },
    ]);
  });

  it('detects http request alias import as network site', async () => {
    const root = await mkdtemp(join(tmpdir(), 'asha-sites-alias-'));
    await mkdir(join(root, 'src'));
    await writeFile(
      join(root, 'src', 'alias.ts'),
      "import { request as httpRequest } from 'node:http';\nexport function f() { httpRequest('https://example.com'); }\n",
    );
    const sites = networkSites(root, ['src']);
    expect(sites).toContainEqual({ file: 'src/alias.ts', symbol: 'f', call: 'http httpRequest' });
  });
});

describe("the suites' network guard (A17)", () => {
  it('refuses a connection to 192.0.2.1, naming it, and allows loopback', async () => {
    expect(() => connect(443, '192.0.2.1')).toThrow(NetworkGuardRefused);
    expect(() => connect({ host: '192.0.2.1', port: 443 })).toThrow(
      'network guard: a test opened a connection to 192.0.2.1, which is not loopback',
    );
    const insecureScheme = 'http';
    await expect(fetch(`${insecureScheme}://192.0.2.1/`, { signal: AbortSignal.timeout(2_000) })).rejects.toThrow();
    expect(connectHost([{ host: '127.0.0.1', port: 1 }])).toBe('127.0.0.1');
    expect(connectHost([{ path: '/tmp/x.sock' }])).toBeUndefined();
    const socket = connect(1, '127.0.0.1');
    socket.on('error', () => undefined);
    socket.destroy();
  });
});

describe('shipped recipes (A17, R17, R20)', () => {
  async function definitions(): Promise<{ file: string; recipe: Record<string, unknown> }[]> {
    const out: { file: string; recipe: Record<string, unknown> }[] = [];
    for (const name of await readdir(join(ROOT, 'recipes')))
      if (name.endsWith('.json'))
        out.push({
          file: `recipes/${name}`,
          recipe: JSON.parse(await readFile(join(ROOT, 'recipes', name), 'utf8')) as Record<string, unknown>,
        });
    for (const team of await readdir(join(ROOT, 'teams'))) {
      const raw = JSON.parse(await readFile(join(ROOT, 'teams', team, 'team.json'), 'utf8')) as {
        members?: Record<string, unknown>[];
      };
      for (const [i, member] of (raw.members ?? []).entries())
        out.push({ file: `teams/${team}/team.json#${String(i)}`, recipe: member });
    }
    return out;
  }

  it('none names a hosted model: no gate suite uses a cloud model (R20)', async () => {
    const hosted = (await definitions()).filter(({ recipe }) =>
      [recipe['model'], recipe['embeddingModel']].some((m) => typeof m === 'string' && m.includes('/')),
    );
    expect(hosted.map((d) => d.file)).toEqual([]);
  });

  it("none grants the reference AWS CLI plugin until its page records R6 (b)'s proxy evidence", async () => {
    const page = await readFile(join(ROOT, 'docs', 'architecture', 'modules-aws-cli.md'), 'utf8');
    const evidence = /^## R6 \(b\) proxy evidence\n+Recorded \d{4}-\d{2}-\d{2}/m.test(page);
    const granting = (await definitions()).filter(
      ({ recipe }) =>
        Array.isArray(recipe['modules']) && (recipe['modules'] as string[]).some((m) => m.startsWith('aws_cli/')),
    );
    if (!evidence) expect(granting.map((d) => d.file)).toEqual([]);
  });
});
