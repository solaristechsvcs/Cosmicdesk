# Verification

Local: npm run check passes. npm test passes HTTP/security and access-policy tests; the MySQL workflow suite is skipped locally because this workstation has no MySQL or Docker runtime. npm audit after the driver override reported zero vulnerabilities.

GitHub Actions provisions MySQL 8.4, imports the original schema, applies migrations twice (checks repeatability after success), and runs the full suite. The database scenario verifies login, customer ownership, private guest links and wrong-token denial, escaped ticket content, private notes and attachment access, assignments, status changes, filtered queues, cross-department read/mutation denial, staff/admin separation, guest disablement, membership revocation, self-demotion protection, help-topic/department creation, audit page access and closed-ticket reply refusal. It uses an isolated disposable database and synthetic accounts; never point the test at production.

No production deployment, Wisp panel test, Docker image build, browser visual inspection, load test or malware scan has been performed by these tests. Verify HTTPS cookies, proxy trust, backups and old private links in staging before public rollout.

## Confirmed CI result

[Helpdesk checks run 41344717524](https://github.com/solaristechsvcs/Cosmicdesk/actions/runs/41344717524) passed on commit b67c734208b81486da8c72345d675408abbb4294. All seven tests passed against MySQL 8.4, with no skips. Baseline import, both migration invocations, syntax checks and production dependency audit passed. The integration scenario also checks department transfer, priority changes and clearing the former assignment. Local HTTP/access tests: six passed, with only the MySQL scenario skipped locally.

## Business layout update

Visually inspected the actual ticket queue and conversation templates using synthetic preview data, plus a 390-pixel-wide queue preview. Checked sidebar navigation, compact table, internal-note styling, ticket-property forms and responsive navigation. These previews use sample data, not a live production database. This supersedes the original release's statement that browser visual inspection had not been performed. No schema migration is required for this layout update.

## Restart updater verification

Updater tests cover protected paths, staging without Git, retaining configuration/environment/uploads, skipping unchanged revisions, checksum and dependency failures, invalid trees/destinations, overlapping update locks, offline fallback, migration failure and source/dependency rollback on activation failure. GitHub CI also smoke-tests the real Node restart entrypoint against MySQL with network updating disabled; it checks health and login-page delivery. Live Wisp restarts are not tested from this workspace.

## Partial migration recovery

MySQL regression coverage reproduces an existing help_topic_id column with missing migration history, verifies recovery and repeat runs, and checks preservation of ticket content, guest token hashes, attachment bytes, custom topics/settings and restricted staff membership. It also removes/recreates missing FK/index objects and confirms that incompatible existing column definitions fail without recording migration completion. Tests use a separate disposable recovery database.

Attachment download regression tests verify original filename/extension, spaces, Unicode, escaped quotes, unchanged bytes, stripped path/control characters, guest authorization and internal-note privacy. The MySQL workflow also verifies private.txt downloads with its stored name and original content.

Theme toggle visually checked on the actual staff ticket template using sample data: dark/light appearance, header action, and persistence after page reload. Theme preference is browser-local and external script loading remains within the existing Content Security Policy.

Discord tests use mocked HTTP only; no live webhook is contacted. Unit tests cover destination validation, redirect refusal, rate-limit/error handling, secret-safe messages and disabled behavior. An isolated MySQL workflow covers admin/CSRF restrictions, masked saved settings, guest/customer creation, atomic queueing, disabled submissions, background delivery, no guest-token/message/email leakage, rate-limit backoff, transient/permanent errors, manual retry, pause/resume across workers and removing a webhook. A real configured Discord channel still needs an administrator's Send test notification check after deployment.

Discord activity regression checks cover an interrupted legacy queue upgrade (preserving job IDs/delivery state), repeated migration, legacy-event delivery, multiple events per ticket, customer/guest/staff public replies, no internal-note alert, assignment/unassignment, open/pending/closed transitions, priority changes, department transfer with cleared assignment, no duplicate alerts for unchanged saves, denied/invalid edits, immutable snapshots, disabled integration, and rollback on queue-insert failure. Network delivery remains mocked so tests never post to a real Discord channel.

Interactive Discord tests cover real Ed25519 signature generation/verification, stale/tampered/unsigned rejection, raw-body PING without browser sessions/CSRF, application/public-key/server/channel verification before bot posting, and normal webhook compatibility. Isolated MySQL coverage exercises admin-only/CSRF-protected mappings; no access from server roles alone; customer/unlinked/wrong-department/wrong-guild/wrong-channel denial; staff attribution and escaped web display; stolen/expired/forged forms; duplicate/concurrent submissions; permission/link revocation and ticket transfer between opening/submitting; atomic rollback on queue failure; safe confirmation outages; administrator cross-department access and closed-ticket semantics. Discord HTTP calls are mocked throughout. Live Discord credentials, endpoint registration and a channel click-through still require the operator setup guide.
