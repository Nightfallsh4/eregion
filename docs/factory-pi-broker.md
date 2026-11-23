# Factory Pi broker

**Current scope:** Pi-backed management and opt-in hosted models for chartered
Factory coding roles: Builder, Planner, Tester, Reviewer, Designer, and Get-Docs.
A job without a hosted selection still uses the original offline image workflow.
Mixed jobs run each unselected role in a separate offline image-model container.
An existing hosted pin never falls back to another model. The public-web tool,
general worker network, and network grants are not enabled.

## Trust boundary

The coordinator and the broker are separate trust domains. The broker uses the
owner-enrolled Pi agent directory and runs under a different OS account. Only
those owner-controlled components may open the administrative Unix socket. Do
not mount its socket, parent directory, configuration, Pi agent directory or
process environment into any worker. Never point the broker at an interactive
user's Pi directory.

The administrative socket lives in a broker-owned, non-group-writable directory.
Only the dedicated coordinator account should share its access group. A process
with access to this socket is trusted to attest coordinator job and role
identities, but the broker independently enforces its installation ID and model
allowlist. Each turn first receives a random capability tied to the entire
immutable, expiring binding. Management capabilities are single-turn; a hosted
capability is issued once to a single phase and permits only that phase's
bounded turns. Replay entries are retained until expiry. Restart invalidates
all outstanding capabilities.
The broker bounds the request, response, connection lifetime and number of turns
and cancels provider I/O on disconnect or revocation. It returns only enumerated
errors; raw provider diagnostics, headers and credentials do not cross the socket.
Inventory does not refresh OAuth or invoke a model.

The coordinator gives the verified offline controller only its launcher socket.
Each hosted role receives only its own phase model socket. Other roles,
pinned quality commands, and integration recipes cannot see either socket.
A role's transcript is mounted separately from the worktree, not shared with
other roles, and removed after terminal settlement. The bridge holds its broker
capability only in memory. Before start, the coordinator
inspects the pinned Podman image, effective command, environment, mounts,
resources, and isolation. Containers retain a read-only root filesystem, no
capabilities, and `--network=none`.

## Owner setup (manual, opt-in)

Use Bun 1.4.0 and a trusted local release with `bun install --frozen-lockfile`.
The broker requires Pi coding-agent and pi-ai **0.73.1**; a mismatched version is
rejected. Locally configured models can use the APIs shipped by that version.
The headless broker does not run extension discovery or execute a project to
register custom providers. Extension-only provider registrations and provider
modes without a resolved Pi request key are unsupported. It passes native Pi
text, tool calls, signatures and usage; it does not accept arbitrary provider
headers, API keys, request hooks or transport options from a turn. Management
expects one valid JSON response, not model-driven direct tool calls.

1. The OS owner installs the [broker service template](../scripts/factory/eregion-factory-model-broker.service)
   separately from the [coordinator service](../scripts/factory/eregion-factory.service).
   Use a dedicated, unprivileged **broker account** and a different coordinator
   account. Give only these accounts the socket's access group. Use a trusted
   root-controlled release path, broker-owned socket directory (0750), and
   owner-only configuration and state (0600/0700). The coordinator must not be
   able to write the broker's installation, agent directory or socket parent.
2. As the **broker account** from a trusted empty working directory, start the
   pinned Pi CLI with `PI_CODING_AGENT_DIR` pointing at its private agent
   directory, e.g. `/var/lib/eregion-factory-broker/pi`, and use Pi's `/login`
   for the desired provider. Follow Pi's provider-supported API key enrollment
   where appropriate. Do not copy your interactive `auth.json`, shell
   environment, sessions or OAuth tokens. Secret input and any browser login
   are operator actions outside the dashboard. Provider login and entitlement
   do not imply that API usage is included in a subscription.
3. Give the broker a new mode-0600 enrollment outside every worker root. Example
   (replace the model with an exact model ID in the installed Pi registry):

   ```json
   {
     "version": 1,
     "installationId": "local-factory",
     "socketPath": "/run/eregion-factory-model-broker/control.sock",
     "agentDir": "/var/lib/eregion-factory-broker/pi",
     "allowedModels": ["openai-codex/EXACT_MODEL_ID"],
     "authModes": { "openai-codex": "oauth" }
   }
   ```

   Default `stored` mode requires a Pi-stored credential. Set `oauth` to require
   a subscription login for the chosen provider, or `api-key` to require a
   Pi-stored API key explicitly. `pi-config` selects owner-configured Pi
   environment or `models.json` credentials, with no stored login. The broker
   does not fall back from a missing/failed stored credential to `models.json`,
   ambient keys, another model or another provider. Adding another supported
   provider requires only Pi enrollment, its explicit auth mode and an exact
   allowlist entry, followed by a broker restart. Review terms, entitlements,
   possible charges and quotas before approving any real request.
4. Install/start the service only after reviewing its paths and permissions.
   To rotate or revoke a login, stop the broker, use Pi as the broker identity,
   then restart. A restart closes streams and invalidates issued capabilities;
   it does not retry them. On provider rejection, inspect the operator account's
   entitlement, quota and exact model outside the worker. Inventory checks
   configured authentication only, not whether a provider will accept a call.

## Empty coordinator configuration

A new installation can use a private configuration without cloning a repository
or selecting a worker image. Use a **new** private path rather than overwriting
an existing file. Example, with a new dashboard secret generated locally:

```json
{
  "stateDir": "/var/lib/eregion-factory/state",
  "operatorId": "factory-owner",
  "projects": [],
  "repos": [],
  "intent": { "version": 1, "standingPreferences": [], "priorities": {} },
  "dashboard": { "port": 4318, "secret": "REPLACE_WITH_RANDOM_SECRET" },
  "piBroker": {
    "installationId": "local-factory",
    "socketPath": "/run/eregion-factory-model-broker/control.sock"
  }
}
```

Run `bun run factory -- doctor --config <private-config>` as the coordinator
account. `no-projects` is an idle state, not a request to fabricate a repository.
`doctor` is read-only and opening the loopback dashboard performs no model call.
In **Agents**, select an allowed model for each management role in its scope.
Sign in outside the browser if the selected Pi provider is not authenticated.
Selections apply to new turns; existing pinned turns keep their exact models.
A missing broker leaves setup readable but blocks Pi-backed inference. Existing
`management.endpoint` configurations remain supported and are mutually
exclusive with `piBroker`.

Back up private settings and SQLite state before applying a revised enrollment;
make a separate protected backup of the broker configuration. Keep the agent
store off workers, preview bundles and verification, including update probation.
Hosted phase leases use schema 27. Back up before migration and follow the
local pilot rollback procedure; do not overwrite newer task state with a stale
database just to switch models.

## Hosted workers (disposable first)

1. Enroll a disposable repository with a charter that permits `b` and a pinned
   quality profile. Use a trusted, locally installed worker image containing
   the Factory worker entrypoint, packaged agents, skills and dependencies at
   `/opt/eregion`. Pin its full image ID. Only mark a compatible image with
   `org.eregion.factory-profile-protocol=1` and
   `org.eregion.factory-hosted-phase-protocol=2`. Protocol 2 adds multi-role
   launches, private role sessions, and verified pause/resume. Drain any hosted
   protocol-1 work on its matching release before upgrading; protocol-1 images
   are not admitted for hosted work on this release. The acceptance fixture
   image is not a production coding image.
2. After configuring the separate broker login and allowlist, choose the
   project in the authenticated **Agents** page. Select a model for Project
   Manager to handle queue triage, if not already set. In **Builder → Select
   hosted model**, choose the exact allowlisted model and enter limits
   for turns, phase duration, input tokens, output tokens and concurrency.
   Add a reported-cost ceiling for a priced model. Hosted coding uses a
   dedicated Pi-stored credential; `pi-config` is not accepted for hosted turns.
   Other chartered roles can be selected independently. The controller keeps
   Builder and Tester authoring serial in mixed or hosted jobs so phases do not
   share a live worktree with each other. The coordinator allows up to three
   Get-Docs handoffs per Planner or Builder step, only after an exact request.
   Get-Docs reads checked-in sources, has no shell or web tool, and may write
   only under the requested `docs/<library>/` directory.
3. `doctor` or the Agents page checks readiness without inference. Selection
   changes affect new attempts; they do not replace an existing model pin.
   Turns are serialized even if a higher concurrency ceiling is entered.
   Image inputs are not accepted. The broker conservatively charges input
   bytes against the token budget, caps requested output, reserves against Pi's
   advertised context window and prices for priced models, and stops on missing
   or exhausted usage. **Reported cost is not a provider billing cap.** Provider
   terms, billing tiers and token accounting must be checked independently.
4. Provider calls send the phase prompt, permitted tool definitions, and tool
   results to the selected provider. Inspect what repository data may be
   disclosed before enrollment. Planner and Designer pauses persist the exact
   checkpoint with a digest in the controller-owned result. A matching answer
   or design decision resumes with a new attempt and fresh authority; a
   modified checkout checkpoint or preview does not resume. The worktree
   retains workflow state, not the broker's auth or session data. Do not
   publish workflow files or include them in production artifacts.
5. After the fake-provider acceptance passes, get separate explicit operator
   approval before any real-provider call, including management triage. Submit
   one bounded disposable request with `factory submit --project PROJECT
   --workflow b --title TITLE --request REQUEST`. Inspect the tracked edit and
   quality outcome before enrolling real projects or enabling unattended use.

Use **Revoke hosted model and stop affected jobs** to invalidate old hosted
pins. Remove all hosted selections for a workflow to return new jobs to the
original image-only path. An active revocation reports fencing
until exit is verified. Cancellation, service stop and broker loss close phase
authority; a restart does not reopen old capabilities or replay a phase. Keep the
worktree and checkpoint when a job is blocked. An unknown or removed container
is not evidence of its exit: inspect the recorded job/phase identity as the
coordinator account and do not delete its records to free capacity.

## Disposable checks

```sh
bun test tests/factory-pi-{provider,broker,settings,network-acceptance}.test.ts tests/factory-empty-setup.test.ts tests/factory-network-fetch.test.ts
EREGION_TEST_DISTINCT_BROKER_UID=1 EREGION_HOSTED_PHASE_PODMAN=1 bun test tests/factory-hosted-worker-acceptance.test.ts
EREGION_TEST_DISTINCT_BROKER_UID=1 bun test tests/factory-pi-broker.test.ts -t 'standalone broker'
EREGION_FACTORY_DOCS_NETNS_TEST=1 bun test tests/factory-network-disposable.test.ts
```

The hosted acceptance test requires rootless Podman, Worktrunk and a locally
available `docker.io/library/node:22-bookworm` base image (or
`EREGION_TEST_NODE_IMAGE`). It resolves the local image ID, builds without
pulling or using network, and exercises a queued edit with Get-Docs, independent
planning and testing after clarification, design sign-off, a mixed offline
Planner and hosted Reviewer, offline quality, review packets, active revocation,
and coordinator crash recovery without replay. With the distinct-UID flag,
rootless Podman subordinate IDs and `setpriv` put the disposable fake broker
under a different Linux UID from the coordinator. The standalone broker check
also exercises native authenticated streaming and credential rotation with the
actual broker entrypoint. Neither test installs a production service or contacts
a real provider.

The network namespace test requires Linux user namespaces, `ip`, `nsenter`, `unshare`,
`nft` and `openssl`. It creates two disposable namespaces linked only to one
another; the simulated public address is not accessed on the Internet. It
checks pinned HTTP(S), TLS hostname validation and zero packets to protected
destinations even when proxy environment variables are present.
This is **not** the reviewer/tester Podman gate. No arbitrary protocol/port
matrix is supported for workers today; current worker, verification and
probation networking remains offline. No real provider, subscription, public
website or deployment is exercised by these tests.
