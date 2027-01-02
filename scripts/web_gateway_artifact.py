"""Fixed Web gateway, notifications and members content contracts; this module never authenticates or installs a release."""
import gzip
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import re
import tarfile

MAX_ARCHIVE = 512 * 1024**2
MAX_CONTENT = 512 * 1024**2
MAX_MANIFEST = 8 * 1024**2
MAX_BUNDLE = 16 * 1024**2
MAX_FILES = 20000
ENTRY = 'payload/src/http-gateway-entry.mjs'

SOURCE_ROOT = Path(__file__).resolve().parents[1]
# The conversation module's *.machine.json files in src/ and src/conversation/.
CONVERSATION_MACHINES = ('send-gate', 'conversation-channel', 'conversation-receipt', 'machine-request', 'machine-file-index',
    'conversation-call', 'conversation-call-entry', 'conversation-background-parent', 'conversation-background-child',
    'conversation-delivery-release', 'conversation-native-delivery', 'receipt-wait', 'receipt-route', 'room-schedule',
    'self-turns-follow', 'fork-notice', 'fork-sweep',
    'room-timeline-index', 'room-checkpoint-save')


def machine_files(*names):
    """Machine files arrive one by one; the packager takes whichever the source carries."""
    return [path.relative_to(SOURCE_ROOT).as_posix() for name in names for path in (SOURCE_ROOT / 'src').rglob(f'{name}.machine.json')]


# Fixed child import closure plus the author's readonly restore fixture.
CONVERSATION_FILES = frozenset('payload/' + name for name in [*machine_files(*CONVERSATION_MACHINES), *'''
package-lock.json
package.json
src/agent-launch-error.mjs
src/avatar-value.mjs
src/conversation-background-ipc.mjs
src/conversation-channel.mjs
src/conversation-delivery-release.mjs
src/conversation-entry.mjs
src/conversation-input.mjs
src/conversation-ipc.mjs
src/conversation-locks.mjs
src/conversation-receipt.mjs
src/conversation-store.mjs
src/conversation-index-checkpoint.mjs
src/conversation-streams.mjs
src/conversation-writer.mjs
src/conversation/authority.mjs
src/conversation/background.mjs
src/conversation/callbacks.mjs
src/conversation/dispatcher.mjs
src/conversation/effects.mjs
src/conversation/native.mjs
src/conversation/observer.mjs
src/conversation/probe-fixture.json
src/conversation/requests.mjs
src/conversation/restore.mjs
src/conversation/results.mjs
src/conversation/routing.mjs
src/conversation/send-gate.mjs
src/conversation/state-compatibility.mjs
src/conversation/step.mjs
src/delivery-tracking.mjs
src/execution-bridge.mjs
src/execution-error.mjs
src/fork-notices.mjs
src/json-file.mjs
src/members/harness-table.mjs
src/loop-stall-log.mjs
src/machine-stream-file.mjs
src/member-identity.mjs
src/message-assets.mjs
src/messenger.mjs
src/module-ipc.mjs
src/module-ipc-call.machine.json
src/module-streams.mjs
src/notifications-ipc.mjs
src/notifications-locks.mjs
src/observer-check.mjs
src/origin-reference.mjs
src/reply-reference.mjs
src/resume-policy.mjs
src/returned-mcp-error.mjs
src/room-access.mjs
src/room-fan-in.mjs
src/room-messenger.mjs
src/room-registry.mjs
src/room-timeline.mjs
src/room-routing.mjs
src/runtime-home.mjs
src/runtime-selection.mjs
src/schedule-definition.mjs
src/schedule-mutations.mjs
src/schedule-templates.mjs
src/seat-command.mjs
src/seat-process.mjs
src/seat-run.machine.json
src/self-turns.mjs
src/server-address.mjs
src/session-interruption.mjs
src/throughline-runner.mjs
src/timeline-index.mjs
src/usage/fcm-schema.mjs
src/diagrams/definition.mjs
src/diagrams/runner.mjs
'''.split()])


def require(condition, code='GATEWAY_ARTIFACT_INVALID'):
    if not condition:
        raise ValueError(code)


def sha256(raw):
    return hashlib.sha256(raw).hexdigest()


def safe_path(name):
    require(isinstance(name, str) and name and not re.search(r'[\\\x00-\x1f\x7f]', name))
    path = PurePosixPath(name)
    require(not path.is_absolute() and str(path) == name and all(p not in ['', '.', '..'] for p in name.split('/')))
    return name


MEMORY_FILES = {'payload/' + name for name in (
    'src/run-memory-runtime.mjs', 'src/memory/factory.mjs', 'src/memory/dispatcher.mjs',
    'src/memory/state-compatibility.mjs', 'src/memory-service.mjs', 'src/memory-search.mjs')}


BUSINESS_FILES = {
    'usage': {'payload/' + name for name in (
        'config/setup-guide.json',
        'package-lock.json',
        'package.json',
        'services/subscriptions/endpoints.json',
        'services/subscriptions/product.json',
        'src/antigravity-model-id.mjs',
        'src/opencode-fuel.mjs',
        'src/auth-ui.mjs',
        'src/card-timelines.mjs',
        'src/distribution-profile.mjs',
        'src/feature-settings.mjs',
        'src/harness-auth.mjs',
        'src/harness-cli.mjs',
        'src/json-file.mjs',
        'src/members/harness-table.mjs',
        'src/module-ipc.mjs',
        'src/module-ipc-call.machine.json',
        'src/module-locks.mjs',
        'src/module-streams.mjs',
        'src/onboarding.mjs',
        'src/owner-questions.mjs',
        'src/runtime-home.mjs',
        'src/secret-requests.mjs',
        'src/server-address.mjs',
        'src/subscriptions.mjs',
        'src/timeline-index.mjs',
        'src/usage-entry.mjs',
        'src/usage-locks.mjs',
        'src/usage/background-agent-settings.mjs',
        'src/usage/channel-dispatcher.mjs',
        'src/usage/channel-protocol.mjs',
        'src/usage/channel.mjs',
        'src/usage/memory-budget-settings.mjs',
        'src/usage/process-results.mjs',
        'src/usage/process-schema.mjs',
        'src/usage/projection.mjs',
        'src/usage/registry-ports.mjs',
        'src/usage/secret-credentials.mjs',
        'src/usage/services.mjs',
        'src/usage/state-compatibility.mjs',
        'src/usage/fcm-schema.mjs',
        'src/usage/harness-cli-notice.mjs',
        'src/usage/messages.mjs',
        'src/usage/messages/ja.json',
        'src/usage/messages/en.json',
        'src/usage/messages/zh-Hans.json',
        'src/usage/messages/zh-Hant.json',
        'src/usage/messages/ko.json',
        'src/usage/messages/es.json',
        'src/usage/messages/es-419.json',
        'src/usage/messages/fr.json',
        'src/usage/messages/fr-CA.json',
        'src/usage/messages/de.json',
        'src/usage/messages/it.json',
        'src/usage/messages/pt-BR.json',
        'src/usage/messages/pt-PT.json',
        'src/usage/messages/nl.json',
        'src/usage/messages/ru.json',
        'src/usage/messages/uk.json',
        'src/usage/messages/pl.json',
        'src/usage/messages/tr.json',
        'src/usage/messages/vi.json',
        'src/usage/messages/th.json',
        'src/usage/messages/id.json',
        'src/usage/messages/ms.json',
        'src/usage/messages/hi.json',
        'src/usage/messages/bn.json',
        'src/usage/messages/ta.json',
        'src/usage/messages/te.json',
        'src/usage/messages/mr.json',
        'src/usage/messages/gu.json',
        'src/usage/messages/kn.json',
        'src/usage/messages/ml.json',
        'src/usage/messages/pa.json',
        'src/usage/messages/ca.json',
        'src/usage/messages/cs.json',
        'src/usage/messages/da.json',
        'src/usage/messages/el.json',
        'src/usage/messages/fi.json',
        'src/usage/messages/hr.json',
        'src/usage/messages/hu.json',
        'src/usage/messages/nb.json',
        'src/usage/messages/ro.json',
        'src/usage/messages/sk.json',
        'src/usage/messages/sl.json',
        'src/usage/messages/sv.json',
        'src/usage/home-login.mjs',
        'src/usage/vendor/login-billing-home.mjs',
        'src/diagrams/definition.mjs',
        'src/diagrams/runner.mjs',
        # Machine files of the usage child arrive one by one; the packager takes whichever the source carries.
        *(path.relative_to(Path(__file__).resolve().parents[1]).as_posix()
          for name in ('cli-install', 'usage-projection', 'projection-copy', 'auth-login', 'setup', 'secret-request',
                       'relay-send', 'push-provider', 'notifications-apply-retry', 'olrw-login-run',
                       'harness-auth-queue', 'secret-handle')
          for path in (Path(__file__).resolve().parents[1] / 'src').rglob(f'{name}.machine.json')),
    )},
    'diagnostics': {'payload/' + name for name in (
        'package-lock.json',
        'package.json',
        'src/agent-launch-error.mjs',
        'src/diagnostic-report-context.mjs',
        'src/diagnostics-dispatcher.mjs',
        'src/diagnostics-entry.mjs',
        'src/diagnostics-ipc.mjs',
        'src/diagnostics-locks.mjs',
        'src/diagnostics-protocol.mjs',
        'src/diagnostics-row.machine.json',
        'src/diagnostics.mjs',
        'src/diagrams/definition.mjs',
        'src/diagrams/runner.mjs',
        'src/json-file.mjs',
        'src/members/harness-table.mjs',
        'src/loop-stall-log.mjs',
        'src/module-ipc.mjs',
        'src/module-ipc-call.machine.json',
        'src/module-locks.mjs',
        'src/module-streams.mjs',
    )},
    'work-graph': {'payload/' + name for name in (
        'package-lock.json',
        'package.json',
        'src/module-ipc.mjs',
        'src/module-ipc-call.machine.json',
        'src/module-locks.mjs',
        'src/module-streams.mjs',
        'src/work-graph-dispatcher.mjs',
        'src/work-graph-entry.mjs',
        'src/work-graph-ipc.mjs',
        'src/work-graph-locks.mjs',
        'src/work-graph-protocol.mjs',
        'src/work-graph/core.mjs',
        'src/work-graph/projection.mjs',
    )},
    'diagram-view': {'payload/' + name for name in (
        'package-lock.json',
        'package.json',
        'src/diagram-view-dispatcher.mjs',
        'src/diagram-view-entry.mjs',
        'src/diagram-view-ipc.mjs',
        'src/diagram-view-locks.mjs',
        'src/diagram-view-protocol.mjs',
        'src/diagram-view/core.mjs',
        'src/diagram-view/layout.mjs',
        'src/diagram-view/marks.mjs',
        'src/module-ipc-call.machine.json',
        'src/module-ipc.mjs',
        'src/module-locks.mjs',
        'src/module-streams.mjs',
    )},
    # package/lock come from distribution/lattice (module_artifact_package.py), not the body's root.
    'lattice': {'payload/' + name for name in (
        'package-lock.json',
        'package.json',
        'src/lattice-dispatcher.mjs',
        'src/lattice-entry.mjs',
        'src/lattice-ipc.mjs',
        'src/lattice-locks.mjs',
        'src/lattice-protocol.mjs',
        'src/lattice/blockers.mjs',
        'src/lattice/cli.mjs',
        'src/lattice/code-chart.mjs',
        'src/lattice/connection-check.mjs',
        'src/diagrams/definition.mjs',
        'src/diagrams/runner.mjs',
        'src/lattice/retract-hold.machine.json',
        'src/conversation/send-gate.mjs',
        *machine_files('send-gate'),
        'src/lattice/add-gate-pass.machine.json',
        'src/lattice/diagram-snapshot.machine.json',
        'src/lattice/machine-step.mjs',
        'src/lattice/chart-archive.machine.json',
        'src/lattice/chart-memo.machine.json',
        'src/lattice/connection-audit-scan.machine.json',
        'src/lattice/connection-entry-check.machine.json',
        'src/lattice/diagram-fetch.machine.json',
        'src/lattice/notice-chart.machine.json',
        'src/lattice/notice-delivery.machine.json',
        'src/lattice/nudge-backoff.machine.json',
        'src/lattice/orphan-card.machine.json',
        'src/lattice/owner-handover.machine.json',
        'src/lattice/reassign-warning.machine.json',
        'src/lattice/sweep-warmup.machine.json',
        'src/lattice/wait-alert.machine.json',
        'src/lattice/add-gate.mjs',
        'src/lattice/diagram-gate.mjs',
        'src/lattice/diagram-snapshot.mjs',
        'src/lattice/read-diagrams.mjs',
        'src/lattice/core.mjs',
        'src/lattice/notices.mjs',
        'src/lattice/nudge.mjs',
        'src/lattice/owner-decisions.mjs',
        'src/lattice/owner-task.mjs',
        'src/lattice/projection.mjs',
        'src/lattice/wait-alerts.mjs',
        'src/lattice/web-seats.mjs',
        'src/module-ipc.mjs',
        'src/module-ipc-call.machine.json',
        'src/module-locks.mjs',
        'src/module-streams.mjs',
    )},
    # package/lock are the body's root files: the child imports only node: builtins and its own files.
    # src/approval-box-extension/http-api.mjs is body-resident (the parent serves the routes) and stays out.
    'approval-box-extension': {'payload/' + name for name in (
        'package-lock.json',
        'package.json',
        'src/approval-box-extension-dispatcher.mjs',
        'src/diagrams/definition.mjs',
        'src/diagrams/runner.mjs',
        # Machine files arrive one by one; the packager takes whichever the source carries.
        *(f'src/approval-box-extension/{path.name}' for path in (Path(__file__).resolve().parents[1] / 'src/approval-box-extension').glob('*.machine.json')),
        'src/approval-box-extension-entry.mjs',
        'src/approval-box-extension-ipc.mjs',
        'src/approval-box-extension-locks.mjs',
        'src/approval-box-extension-protocol.mjs',
        'src/approval-box-extension/answer-relay.mjs',
        'src/approval-box-extension/client.mjs',
        'src/approval-box-extension/core.mjs',
        'src/approval-box-extension/entitlement.mjs',
        'src/approval-box-extension/link-plan.mjs',
        'src/approval-box-extension/operations.mjs',
        'src/approval-box-extension/origin-view.mjs',
        'src/approval-box-extension/owner-lane.mjs',
        'src/approval-box-extension/secret-mirror.mjs',
        'src/module-ipc.mjs',
        'src/module-ipc-call.machine.json',
        'src/module-locks.mjs',
        'src/module-streams.mjs',
    )},
    # The child imports only node: builtins and its own files. src/auth-mediation/mcp.mjs (the seat tool) and scripts/auth-mediation/relay.py (the socket relay run as the seat uid) are body-side and stay out.
    'auth-mediation': {'payload/' + name for name in (
        'package-lock.json',
        'package.json',
        'src/auth-mediation-dispatcher.mjs',
        'src/diagrams/definition.mjs',
        'src/diagrams/runner.mjs',
        # Machine files arrive one by one; the packager takes whichever the source carries.
        *(f'src/auth-mediation/{path.name}' for path in (Path(__file__).resolve().parents[1] / 'src/auth-mediation').glob('*.machine.json')),
        'src/auth-mediation-entry.mjs',
        'src/auth-mediation-ipc.mjs',
        'src/auth-mediation-protocol.mjs',
        'src/auth-mediation-runhost.mjs',
        'src/auth-mediation/vendor-contract.mjs',
        'src/auth-mediation/vendor-client.mjs',
        'src/auth-mediation/vendor.mjs',
        'src/auth-mediation/audit-log.mjs',
        'src/auth-mediation/browser-login.mjs',
        'src/auth-mediation/core.mjs',
        'src/auth-mediation/direct-entry.mjs',
        'src/auth-mediation/env.mjs',
        'src/auth-mediation/identity.mjs',
        'src/auth-mediation/gmail.mjs',
        'src/auth-mediation/run.mjs',
        'src/auth-mediation/httpstream.mjs',
        'src/auth-mediation/http.mjs',
        'src/auth-mediation/imap.mjs',
        'src/auth-mediation/items.mjs',
        'src/auth-mediation/keyuse.mjs',
        'src/auth-mediation/mail.mjs',
        'src/auth-mediation/policy.mjs',
        'src/auth-mediation/repo-read.mjs',
        'src/auth-mediation/redact.mjs',
        'src/auth-mediation/runhost-client.mjs',
        'src/auth-mediation/service.mjs',
        'src/auth-mediation/sshkey.mjs',
        'src/module-ipc.mjs',
        'src/module-ipc-call.machine.json',
        'src/module-locks.mjs',
        'src/module-streams.mjs',
    )},
    # src/seat-clones/workspace-cli.mjs (run as the seat uid) is body-side and stays out.
    'seat-clones': {'payload/' + name for name in (
        'package-lock.json',
        'package.json',
        'src/diagrams/definition.mjs',
        'src/diagrams/runner.mjs',
        'src/json-file.mjs',
        'src/members/harness-table.mjs',
        'src/module-ipc.mjs',
        'src/module-ipc-call.machine.json',
        'src/module-locks.mjs',
        'src/module-streams.mjs',
        'src/seat-clones-dispatcher.mjs',
        'src/seat-clones-entry.mjs',
        'src/seat-clones-ipc.mjs',
        'src/seat-clones-protocol.mjs',
        'src/seat-clones/child-ports.mjs',
        'src/seat-clones/clone.machine.json',
        'src/seat-clones/key.machine.json',
        'src/seat-clones/manager.mjs',
        'src/seat-clones/workspace.mjs',
    )},
}

EXECUTION_FILES = {'payload/' + name for name in (
    'config/common-agents.md',
    'package-lock.json',
    'package.json',
    'src/agent-launch-error.mjs',
    'src/aiterm-client.mjs',
    'src/aiterm-hooks.mjs',
    'src/antigravity-model-id.mjs',
    'src/opencode-fuel.mjs',
    'src/aiterm-native.mjs',
    'src/aiterm-transport.mjs',
    'src/seat-feed.mjs',
    'src/aiterm-wait-process.mjs',
    'src/automatic-configuration-application.mjs',
    'src/bot-administration.mjs',
    'src/bot-environment.mjs',
    'src/seat-gitconfig-link.machine.json',
    'src/bot-execution-errors.mjs',
    'src/bot-goals.mjs',
    'src/install-config.mjs',
    'src/bot-session-state.mjs',
    'src/capacity-continuation.mjs',
    'src/clone-seats.mjs',
    'src/claude-limit-text.mjs',
    'src/configuration-intents.mjs',
    'src/configuration-lock.mjs',
    'src/configuration-request.mjs',
    'src/configuration-requests.mjs',
    'src/current-work.mjs',
    'src/delivery-job.mjs',
    'src/diagnostic-report-context.mjs',
    'src/execution-bridge.mjs',
    'src/execution-dispatcher.mjs',
    'src/execution-error.mjs',
    'src/execution-failure-report.mjs',
    'src/execution-seat-capabilities.mjs',
    'src/execution-transport.mjs',
    'src/gemini-web-seat.mjs',
    'src/harness-accounts.mjs',
    'src/harness-cli-wait.mjs',
    'src/http-response.mjs',
    'src/idle-sessions.mjs',
    'src/json-file.mjs',
    'src/members/harness-table.mjs',
    'src/launch-gate.mjs',
    'src/loop-stall-log.mjs',
    'src/machine-stream-reader.mjs',
    'src/mcp-request-context.mjs',
    'src/members-admission.mjs',
    'src/members/deletion.mjs',
    'src/members/instructions.mjs',
    'src/memory-budget-record.mjs',
    'src/memory-pressure.mjs',
    'src/model-catalog.mjs',
    'src/model-handoff.mjs',
    'src/module-ipc.mjs',
    'src/module-ipc-call.machine.json',
    'src/owner-profile.mjs',
    'src/remote-route.mjs',
    'src/remote-seats.mjs',
    'integrations/ratchet/bin/bellteam-ratchet-remote.mjs',
    'integrations/ratchet/bin/restriction-reminder.machine.json',
    'integrations/ratchet/harness-entries.json',
    'src/resume-pipe.mjs',
    'src/resume-policy.mjs',
    'src/resume-storage.mjs',
    'src/returned-mcp-error.mjs',
    'src/usage/messages.mjs',
    'src/usage/messages/ja.json',
    'src/usage/messages/en.json',
    'src/usage/messages/zh-Hans.json',
    'src/usage/messages/zh-Hant.json',
    'src/usage/messages/ko.json',
    'src/usage/messages/es.json',
    'src/usage/messages/es-419.json',
    'src/usage/messages/fr.json',
    'src/usage/messages/fr-CA.json',
    'src/usage/messages/de.json',
    'src/usage/messages/it.json',
    'src/usage/messages/pt-BR.json',
    'src/usage/messages/pt-PT.json',
    'src/usage/messages/nl.json',
    'src/usage/messages/ru.json',
    'src/usage/messages/uk.json',
    'src/usage/messages/pl.json',
    'src/usage/messages/tr.json',
    'src/usage/messages/vi.json',
    'src/usage/messages/th.json',
    'src/usage/messages/id.json',
    'src/usage/messages/ms.json',
    'src/usage/messages/hi.json',
    'src/usage/messages/bn.json',
    'src/usage/messages/ta.json',
    'src/usage/messages/te.json',
    'src/usage/messages/mr.json',
    'src/usage/messages/gu.json',
    'src/usage/messages/kn.json',
    'src/usage/messages/ml.json',
    'src/usage/messages/pa.json',
    'src/usage/messages/ca.json',
    'src/usage/messages/cs.json',
    'src/usage/messages/da.json',
    'src/usage/messages/el.json',
    'src/usage/messages/fi.json',
    'src/usage/messages/hr.json',
    'src/usage/messages/hu.json',
    'src/usage/messages/nb.json',
    'src/usage/messages/ro.json',
    'src/usage/messages/sk.json',
    'src/usage/messages/sl.json',
    'src/usage/messages/sv.json',
    'src/diagrams/definition.mjs',
    'src/diagrams/runner.mjs',
    # Execution's machine files sit directly under src/; the other modules that keep theirs there are left out.
    *(f'src/{path.name}' for path in (SOURCE_ROOT / 'src').glob('*.machine.json')
      if path.name.removesuffix('.machine.json') not in ('http-gateway', 'diagnostics-row', *CONVERSATION_MACHINES)),
    'src/running-exclusions.mjs',
    'src/runtime-home.mjs',
    'src/runtime-selection.mjs',
    'src/seat-activity.mjs',
    'src/seat-command.mjs',
    'src/seat-oom-bias.mjs',
    'src/seat-process.mjs',
    'src/seat-run.machine.json',
    'src/seat-turns.mjs',
    'src/seat-view-shadow.mjs',
    'src/session-interruption.mjs',
    'src/stop-failure-report.mjs',
    'src/throughline-context.mjs',
    'src/throughline-runner.mjs',
    'src/user-rules.mjs',
)}

BUSINESS_STATE = {
    'usage': dict(settingsFeatures=['routing','callBridge','cloudflare','diagnostics','notifications','thinkingDisplay','openCodeCredit'], onboardingSchema='bellteam.onboarding.v1', subscriptionSchema='bellteam.subscription.v1', requestEncoding='json-files', secretEncoding='stored-or-private-reference-v2', handoffSchema='bellteam.usage-volatile.v1'),
    'diagnostics': dict(diagnostics='unversioned-rows-array', investigations='optional-fingerprint-map'),
    'work-graph': dict(state='none'),
    'diagram-view': dict(state='none'),
    'lattice': dict(state='none'),
    'approval-box-extension': dict(state='none'),
    'auth-mediation': dict(state='policy-v2'),
    'seat-clones': dict(state='seat-clones-v1'),
}

def state_form(value):
    """Form of a published stateCompatibility value: a token, or up to 32 camelCase keys of tokens, small ints or token lists."""
    token = lambda v: type(v) is str and re.fullmatch(r'[A-Za-z0-9._:,/+-]{1,128}', v) is not None
    scalar = lambda v: token(v) or type(v) is int and 0 <= v < 2 ** 31
    if type(value) is str:
        return token(value)
    return (type(value) is dict and 0 < len(value) <= 32 and all(re.fullmatch('[a-z][A-Za-z0-9]{0,63}', k) for k in value)
            and all(scalar(v) or type(v) is list and len(v) <= 32 and all(token(i) for i in v) for v in value.values()))


def validate_memory_state(value):
    fixed = dict(memoryUserVersion=0, knowledgeUserVersion=0,
        memoryRequiredSchemaSha256='aac945fb2c594987168317fd857233fb41274072ad6b0d032563459fb4b3733f',
        knowledgeRequiredSchemaSha256='7197ac37c820132a47c4404887df9880058e504db9d42a255b726ebed5d8eccd',
        knowledgeEncoding='utf8', knowledgeFrontmatterFields='id,title,source,created_at,confidence,tags')
    require(type(value) is dict and set(value) == {*fixed, 'searchIndexVersion'}
            and all(type(value[k]) is type(v) and value[k] == v for k, v in fixed.items())
            and type(value['searchIndexVersion']) is str
            and re.fullmatch(r'1:[0-9]+(?:\.[0-9]+){1,3}', value['searchIndexVersion']), 'MEMORY_STATE_INCOMPATIBLE')
    return value


def contract(component):
    require(component in ('web-gateway', 'notifications', 'members', 'memory', 'usage', 'diagnostics', 'execution', 'conversation', 'work-graph', 'lattice', 'approval-box-extension', 'auth-mediation', 'seat-clones', 'diagram-view'), 'MODULE_COMPONENT_INVALID')
    entry = 'payload/src/execution-dispatcher.mjs' if component == 'execution' else 'payload/src/run-memory-runtime.mjs' if component == 'memory' else ENTRY if component == 'web-gateway' else f'payload/src/{component}-entry.mjs'
    runtime = dict(os='linux', nodeMajor=26, parentProtocol=1)
    # Install accepts the module's own signed file list; only the public entry contract is fixed here.
    # The *_FILES sets above select what the packager takes from the module's source commit; they never gate install.
    required = {entry} if component == 'memory' else {entry, 'payload/package.json', 'payload/package-lock.json'}
    if component == 'notifications':
        runtime.update(parentProtocol=2, stateSchema=2)
    elif component == 'execution':
        runtime['stateCompatibility'] = 'bellteam.execution-state.v1'
    elif component in BUSINESS_FILES:
        runtime['stateCompatibility'] = BUSINESS_STATE[component]
    elif component == 'members':
        # Match the writer's existing formats; exchange never authorizes migration.
        runtime['stateCompatibility'] = dict(
            botProfileSchema='bellteam.bot.v9', jobTitlesSchema='bellteam.job-titles.v1', scheduleSchema='bellteam.schedule.v1',
            ownerProfileSchema='bellteam.owner-profile.v1', deletionReceiptSchema='bellteam.bot-deletion.v1',
            userRulesEncoding='utf8', initializedMarker='.initialized')
    elif component == 'conversation':
        runtime['stateSchema'] = None
        runtime['stateCompatibility'] = dict(
            directRecordSchemas=['bellteam.direct-message.v1', 'bellteam.interim-word.v1', 'bellteam.delivery-status.v1', 'bellteam.delivery-summary.v1'],
            roomRecordSchemas=['bellteam.room-timeline.v1'],
            roomSchema='bellteam.room.v1', scheduleSchema='bellteam.schedule.v1', selfTurnsSchema='bellteam.self-turns.v1',
            imageMimeTypes=['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
            readerContract='bellteam.conversation-reader.v1')
    return entry, runtime, required


def validate_manifest(value, source=None, arch=None, *, component='web-gateway', state=None):
    """state: the publisher passes a published row's own stateCompatibility; installers leave it None (this body's contract)."""
    require(type(value) is dict and set(value) == {'schema', 'component', 'sourceCommit', 'entry', 'runtime', 'files'})
    entry, fixed_runtime, required = contract(component)
    if state is not None:
        require(state_form(state) and (component == 'memory' or 'stateCompatibility' in fixed_runtime), 'MODULE_STATE_INVALID')
        if component != 'memory': fixed_runtime = {**fixed_runtime, 'stateCompatibility': state}
    require(value['schema'] == f'bellteam.{component}.artifact.v1' and value['component'] == component)
    require(isinstance(value['sourceCommit'], str) and re.fullmatch('[a-f0-9]{40}', value['sourceCommit']))
    require(source is None or value['sourceCommit'] == source, 'GATEWAY_SOURCE_MISMATCH')
    require(value['entry'] == entry)
    runtime = value['runtime']
    require(type(runtime) is dict and set(runtime) == {*fixed_runtime, 'arch', *(['stateCompatibility'] if component == 'memory' else [])})
    if component == 'memory': require(runtime['stateCompatibility'] == state, 'MODULE_STATE_INCOMPATIBLE') if state is not None else validate_memory_state(runtime['stateCompatibility'])
    elif state is not None: require(runtime['stateCompatibility'] == state, 'MODULE_STATE_INCOMPATIBLE')
    require(runtime['arch'] in ['amd64', 'arm64'] and all(type(runtime[key]) is type(wanted)
            and runtime[key] == wanted for key, wanted in fixed_runtime.items()))
    require(arch is None or runtime['arch'] == arch, 'GATEWAY_ARCH_MISMATCH')
    require(type(value['files']) is list and 0 < len(value['files']) <= MAX_FILES)
    names = set()
    total = 0
    for file in value['files']:
        require(type(file) is dict and set(file) == {'path', 'bytes', 'sha256'})
        name = safe_path(file['path'])
        require(name.startswith('payload/') and name not in names)
        require(type(file['bytes']) is int and 0 <= file['bytes'] <= MAX_CONTENT)
        require(isinstance(file['sha256'], str) and re.fullmatch('[a-f0-9]{64}', file['sha256']))
        names.add(name)
        total += file['bytes']
    require(total <= MAX_CONTENT)
    # A missing import fails the candidate probe before the swap, and the old version keeps serving.
    require(required <= names)
    return value


def write_archive(payload, output, source, arch, *, component='web-gateway', state_compatibility=None):
    payload = Path(payload).resolve()
    inventory = []
    paths = {}
    for path in sorted(payload.rglob('*')):
        if path.is_dir():
            require(not path.is_symlink(), 'GATEWAY_LINK_INVALID')
            continue
        target = path.resolve()
        require(target.is_relative_to(payload) and target.is_file(), 'GATEWAY_LINK_INVALID')
        name = safe_path('payload/' + path.relative_to(payload).as_posix())
        data = target.read_bytes()
        inventory.append(dict(path=name, bytes=len(data), sha256=sha256(data)))
        paths[name] = target
    entry, runtime, required = contract(component)
    if component == 'execution': require(EXECUTION_FILES <= paths.keys())
    if component == 'memory': runtime['stateCompatibility'] = validate_memory_state(state_compatibility)
    else: require(state_compatibility is None)
    manifest = validate_manifest(dict(schema=f'bellteam.{component}.artifact.v1', component=component,
        sourceCommit=source, entry=entry, runtime={**runtime, 'arch': arch}, files=inventory), component=component)
    metadata = (json.dumps(manifest, sort_keys=True, separators=(',', ':')) + '\n').encode()
    require(len(metadata) <= MAX_MANIFEST)
    expected_files = {f['path']: f for f in inventory}
    with Path(output).open('xb') as stream:
        with gzip.GzipFile(filename='', mode='wb', fileobj=stream, mtime=0) as compressed:
            with tarfile.open(fileobj=compressed, mode='w|', format=tarfile.USTAR_FORMAT) as tar:
                for name in ['manifest.json', *paths]:
                    data = metadata if name == 'manifest.json' else paths[name].read_bytes()
                    if name != 'manifest.json':
                        expected = expected_files[name]
                        require(len(data) == expected['bytes'] and sha256(data) == expected['sha256'], 'GATEWAY_CONTENT_CHANGED')
                    item = tarfile.TarInfo(name)
                    item.size = len(data)
                    item.mode = 0o444
                    tar.addfile(item, io.BytesIO(data))
    require(Path(output).stat().st_size <= MAX_ARCHIVE)
    return manifest


def check_archive(stream, source=None, arch=None, *, component='web-gateway', state=None):
    stream.seek(0)
    found = set()
    total = 0
    manifest = None
    with tarfile.open(fileobj=stream, mode='r|gz') as tar:
        for item in tar:
            name = safe_path(item.name)
            require(item.isfile() and not item.sparse and name not in found)
            found.add(name)
            require(len(found) <= MAX_FILES + 1 and 0 <= item.size <= MAX_CONTENT)
            total += item.size
            require(total <= MAX_CONTENT + MAX_MANIFEST)
            body = tar.extractfile(item)
            if manifest is None:
                require(name == 'manifest.json' and item.size <= MAX_MANIFEST)
                metadata = body.read()
                manifest = validate_manifest(json.loads(metadata), source, arch, component=component, state=state)
                expected = {f['path']: f for f in manifest['files']}
            else:
                require(name in expected and item.size == expected[name]['bytes'])
                digest = hashlib.sha256()
                for block in iter(lambda: body.read(128 * 1024), b''):
                    digest.update(block)
                require(digest.hexdigest() == expected[name]['sha256'], 'GATEWAY_CONTENT_CHANGED')
    require(manifest is not None and found == {'manifest.json', *expected})
    return manifest, sha256(metadata)
