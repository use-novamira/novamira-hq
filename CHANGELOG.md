# Changelog

## 1.0.0-rc.2 - 2026-12-21

### Changed

- Novamira HQ now includes Novamira CLI 1.5.0, whose commands are faster on
  Windows.
- Installed from npm or built from source, Novamira HQ now requires Node.js
  22.12 or newer. The desktop app is not affected.

### Fixed

- On Windows, a command run from the terminal now ends as soon as it has
  printed its result. It used to stay open for about two more minutes, waiting
  for the helper that checks the permissions of HQ's files to stop by itself.
- On Windows, saving or removing a hosting profile starts PowerShell fewer
  times.
- On Windows, `novamira-hq doctor` no longer reports unsafe storage
  permissions right after the first hosting profile is added. The folder that
  holds HQ's state is now private to you from the moment HQ creates it.
- Novamira setup on cPanel and WHM accounts without WP Toolkit works on
  servers older than cPanel 136. It used to stop every time with "The system
  could not find the function "rename_file" in the module "Fileman"" and leave
  the temporary installer's files on the site, because those servers have no
  such function. There HQ now renames and removes the installer through
  cPanel's older file API, and also removes what earlier failed attempts left
  behind. A server that offers neither way is refused before anything is
  uploaded.
- A WHM address entered for a cPanel hosting account is now refused with a
  message that says so and points to the WHM account type. HQ used to answer
  only that cPanel rejected the username and API token; that message now also
  says a token created in WHM works only with a WHM hosting account.
- The dashboard asks a connected site about its connection once at a time.
  Switching to another window and back while the Sites page was still loading
  used to send the same check again on every return, and reloading the page
  did the same, so a site that answers slowly received several checks at once.
  The page now waits for the check it started, and HQ joins a check of the
  same site that is already under way instead of starting another.
- A site operation that could not finish now says why: the site did not
  answer within 35 seconds, the result was larger than HQ accepts, or HQ could
  not find or start its bundled site CLI. All of these used to end with
  "Novamira CLI did not return a complete result." When the CLI never started,
  the message also says that nothing was sent to the site.
- A site operation is no longer discarded when the site CLI prints many
  warnings next to a complete result.
- The name fields for a site, a manually added site and a saved push check the
  name as you type again. Browsers had stopped applying the rule, so a name
  that is not allowed was refused only after submitting.
- On macOS, the desktop app connects to a site created with Local over HTTPS.
  It used to answer that the site could not be reached, whether or not Trust
  had been pressed in Local. HQ accepts only the exact certificate Local
  created for that site, and only for a local name (`.local`, `.test`,
  `.localhost`) that points to this computer. Nothing has to be trusted by
  hand.
- When a local HTTPS site cannot be reached, the message now mentions the
  site's certificate and the `http://` address ending in `.localhost` as
  another way to connect it, where it used to ask only about the plugin.

## 1.0.0-rc.1 - 2026-12-08

### Fixed

- The update check no longer offers an older build as an update. Prerelease versions now number with a dot (`rc.1`), which orders correctly.

## 1.0.0-beta11 - 2026-11-25

### Changed

- Novamira HQ works with Novamira v2 and its AI approvals.

## 1.0.0-beta10 - 2026-10-30

### Fixed

- Novamira setup works on Kinsta. It used to stop every time with "Failed to
  determine the PHP version before plugin install.", because Kinsta reports
  whether a WP-CLI command succeeded but never what it printed. Setup now
  checks for an existing plugin and its activation from command results
  alone, takes the site URL from the environment's primary domain, and leaves
  the PHP check to WordPress, which refuses to install Novamira on PHP older
  than 8.0. For the same reason, `--ignore-requirements` is not accepted for
  Kinsta setup.

## 1.0.0-beta9 - 2026-10-28

### Tweak

- Hostinger Agency hosting websites now appear in Sites next to regular
  Hostinger hosting, detected automatically with the same API token. Hostinger
  does not let HQ install plugins on Agency sites, so install and activate
  Novamira in WordPress, turn on AI Abilities, then use Connect. Accounts
  without Agency hosting keep listing their sites as before. Thanks to
  AGENTUR.STUDIO for contributing the tweak.

### Fixed

- A site can be added manually by typing just its domain, such as
  example.com. HQ connects over https://, where the form previously refused
  the address with "Please enter a URL" until a scheme was typed.
- One-click setup of Claude Code and Codex works again when the
  `novamira-hq` terminal command is not enabled, as on a fresh Windows
  install. Before, they were registered with `--v8-flags=--mcp` instead of
  `--mcp` and could not connect to HQ. Setting the client up again from HQ now
  replaces such a broken entry instead of reporting that one already exists.

## 1.0.0-beta8 - 2026-10-20

### Added

- SandyWP can now be connected with an API key. HQ lists your sandboxes with
  their status and expiry, can create new ones from the command line, and can
  set up Novamira on a ready sandbox by uploading and activating the official
  plugin, never overwriting a Novamira folder that is already there. HQ cannot
  turn on AI Abilities on SandyWP, so enable them manually in the Novamira
  settings in WordPress before connecting.

### Tweak

- Sites running Novamira 1.12.10 and newer, which name the full-access OAuth
  scope `full_access` instead of `mcp`, can be set up and connected again.
  Novamira setup accepts them, and the bundled Novamira CLI is updated to
  1.3.6 so login and existing connections keep working.

### Fixed

- Rocket.net sites that have a staging site now show both in Sites: the
  production site is listed as live and its staging site appears beside it.
  Before, HQ listed a production site as staging and left its real staging
  site out.

## 1.0.0-beta7 - 2026-10-19

### Added

- Read Mode can now be turned on for a connected site from its menu in
  Sites, and from the Novamira Pro page after installing Pro. HQ first checks
  the site, then turns Read Mode on through Novamira Pro. It needs an
  up-to-date Novamira Pro with an active license. HQ does not turn Read Mode
  off: a WordPress administrator does that on the Read Mode page in the
  Novamira menu or with `wp novamira read-mode disable`.

### Changed

- The Windows installer and Novamira HQ for Windows are now signed by our
  company, Ovation S.r.l., so Windows and antivirus software can verify
  where they come from.

## 1.0.0-beta6 - 2026-10-13

### Added

- WHM servers can now be connected with a reseller's API token as well as
  root's: enter the reseller's user name as the WHM user. HQ then lists
  WordPress, creates and lists backups only for the accounts that reseller
  owns, and sets up Novamira with the temporary installer after your
  approval, since WHM's WP Toolkit does not accept reseller tokens. The
  reseller needs the list-accts privilege, and create-user-session for the
  installer; when one is missing, HQ names it.

### Changed

- Windows releases now ship only the installer,
  `novamira-hq-setup-windows-x86_64.exe`. The portable
  `novamira-hq-desktop-windows-x86_64.exe` is no longer published; download
  the installer from https://novamira.ai/hq if your version does not offer
  the update.

## 1.0.0-beta5 - 2026-10-12

### Changed

- The bundled Novamira CLI is updated to 1.3.4. On Windows, a site profile
  that stores its credentials in a file can log in again after its stored
  credential is removed, including after a failed token refresh, instead of
  stopping with an internal error.

### Added

- Configure your AI now includes Antigravity. Antigravity cannot add a local
  server by itself, so HQ gives you the configuration to paste into
  `~/.gemini/config/mcp_config.json`. Antigravity, the Antigravity IDE and the
  agy CLI all read that file.
- When Novamira HQ runs from a different place than before (moved,
  reinstalled, or installed after using the portable Windows app), Configure
  your AI lists the AI clients that still start the old location and offers
  the fix for each one. On macOS it also warns when Novamira HQ runs outside
  Applications.
- Windows now has an installer. It installs Novamira HQ for your user account
  in a fixed folder, adds it to the Start menu and to Installed apps, and
  updates replace the app in the same place, so AI clients you configured keep
  working. Uninstalling keeps your settings and credentials.
- cPanel hosting accounts can now be connected with the HTTPS cPanel address
  (panel URL), the cPanel username and an API token. HQ lists WordPress at the
  root of each domain, creates and lists whole-account backups (they count
  against the account's disk quota), and sets up Novamira: through WP Toolkit
  when the account has it, otherwise, after your approval, through a temporary
  installer that removes itself after one run; when Novamira is already
  installed, HQ uploads only that installer, no ZIP.
  Restoring backups, clearing caches and changing PHP are not available
  through cPanel's user API.
- WHM servers can now be connected with the HTTPS WHM address and a root API
  token. HQ lists WordPress at the root of every cPanel account's domains,
  creates and lists account backups, and installs Novamira through WHM's WP
  Toolkit or, with your approval, a temporary installer.

### Fixed

- On Windows, Novamira HQ no longer stops at startup with "The application
  acknowledgement record is unreadable or unsafe" when the Windows user name
  (or the folder that holds HQ's data) contains letters outside ASCII, such as
  Ö, Ş or é. HQ passed those paths to its permission check in a form Windows
  PowerShell misread.
- On Windows, opening Novamira HQ from the Start menu no longer leaves a
  console or Windows Terminal window open beside the app.
- On macOS, Claude Code started from a terminal no longer stops with
  "suspended (tty input)" when it starts HQ's connector, and moving the mouse
  no longer prints stray characters at the prompt. HQ's lookup of the
  programs installed on the Mac took over the terminal and did not give it
  back.

## 1.0.0-beta4 - 2026-10-07

### Changed

- The bundled Novamira CLI is updated to 1.3.3. When `site-cli auth login`
  opens the browser it now also prints the authorization URL, so it can be
  opened in the browser where you are signed in to WordPress, and a login that
  times out explains how to retry.

### Fixed

- In Sites, each hosting environment now shows as connected only when its own
  address has a WordPress connection. Before, a Plesk subdomain could borrow
  its parent domain's connection, and a Kinsta or WP Engine environment could
  borrow another environment's, so Install Novamira Pro and Disconnect acted on
  the wrong site. An environment connected under an address other than its own
  now shows as not connected until it is connected with its own address.
- On Linux, HQ now detects an installed `secret-tool`, so hosting credentials
  and the Pro licence key save to the Secret Service instead of HQ reporting
  that the OS credential service is unavailable.
- Cloudways accounts can now be connected. HQ sent the Access Token in a
  header Cloudways no longer accepts, so every attempt failed with HTTP 400
  "Check the access token parameter" and the token never showed as used.
- Backup lists in Hosting tools and the restore backup menu now show when each
  backup was created as a readable date in your computer's time zone, with the
  zone named next to it, instead of a raw provider timestamp. If the time zone
  cannot be determined, dates are shown in UTC.
- Hosting tools reports now show file sizes in readable units, such as 683 KB,
  instead of raw byte counts, and long values such as backup file names wrap
  inside their column instead of overlapping the next one.

## 1.0.0-beta3 - 2026-10-01

### Added

- xCloud hosting accounts can now be connected with an API token. HQ lists
  WordPress sites and their staging sites, creates backups, purges the page
  cache, updates plugins and themes, and shows access logs and site events.
  Without a team, HQ uses the first team the token can access. The xCloud API
  cannot install plugins, create or push staging sites, or restore backups, so
  those actions stay unavailable for xCloud.

### Fixed

- Connecting a site that is already connected, with or without a different
  name, now reuses the existing connection instead of adding the site twice.
- Local development sites on `*.localhost` domains can now be connected over
  HTTP, matching the bundled Novamira CLI. Sites on `.local` domains connect
  over HTTPS, and HQ now explains how to enable it when plain HTTP is entered.
- In the desktop app, site connections now trust certificates in the system
  trust store, such as the one Local installs for HTTPS `.local` sites.
- When a site cannot be reached or is not ready during connection, HQ now asks
  whether Novamira is installed and active. The message points to Setup
  Novamira only where the dashboard offers it for that site.
- File uploads through the HQ MCP connector now receive the temporary upload
  token needed to transfer the file, where it was previously hidden.

## 1.0.0-beta2 - 2026-09-28

### Added

- Plesk hosting accounts now list domains even without WP Toolkit. With WP
  Toolkit active, HQ can discover WordPress installations, set up Novamira Free,
  create and restore backups, and copy files or databases between selected
  installations, including across domains.

### Tweak

- Connecting a site that is already ready for Novamira now opens authorization
  sooner.

### Fixed

- Hosting account names now accept accented characters, and validation errors
  let you correct the details and retry.
- Windows desktop startup now works from shortcuts without administrator access
  or downloading native libraries at launch.
- Windows credential storage and site connection checks now work reliably,
  including when authorization verification takes longer to complete.
- macOS command registration now uses the signed standalone launcher, including
  after moving the app.
- Novamira setup now accepts WordPress development builds such as
  `7.2-alpha-63789` when their numeric version meets the required minimum.
- After connecting a hosting account, HQ now confirms verified access and links
  to Sites without showing an actions table that was not verified for that
  account.
- Windows onboarding can save its acknowledgement without running Novamira HQ
  as an administrator. Private storage retains the current user's ownership
  while its access rules are secured; write failures now show a useful message.

## 1.0.0-beta1 - 2026-09-22

First public beta for 1.0.

### Added

- Initial `@novamira/hq` package: hosting provisioning CLI and local dashboard.
- The `hosting` command tree and the `config` hosting-profile commands: 70
  subcommands over eight providers, all rendering the v1 envelope.
- Focused contract tests freeze the v1 command surface.
- `hosting novamira setup`: installs and activates the Novamira plugin over
  provider WP-CLI, enables the two `novamira_ai_abilities_*` options, verifies
  the site against HQ's own copy of the site CLI's v1 compatibility matrix, and
  prints the `novamira auth login <url>` handoff. HQ writes no site credential,
  stores no site profile, and creates no WordPress user, so the Go program's
  `--username`, `--app-name`, `--site-profile` and `--replace-profile` flags and
  its `rest_url` / `username` / `credential` / `site_profile` / `config_path`
  output fields are gone permanently.
- The compatibility preflight: one public, unauthenticated
  `GET {siteUrl}/.well-known/oauth-protected-resource` per setup run, with no
  `Authorization` header, same-origin manual redirects, a 256 KiB ceiling and a
  bounded retry band. A failed check fails the invocation and names the check;
  `--no-compat-check` skips it and says so in the output.
- The `server_unsupported` error code at exit 4, for a site that cannot run the
  plugin — its PHP version, its WordPress version, the installed plugin's
  version, its REST contract, its feature flags, or its published compatibility
  document.
- `NOVAMIRA_HQ_ALLOW_INSECURE_HTTP=1` accepts a plain-HTTP site URL that is not
  loopback, and a plain-HTTP loopback package registry; HQ never reads the site
  CLI's `NOVAMIRA_ALLOW_INSECURE_HTTP`.
- The local dashboard (`novamira-hq dashboard`): loopback-only binding, a
  per-process mutation token carried in a header and never in a URL, a
  DNS-rebinding guard, and seven pages driven by Datastar over SSE.
- `novamira-hq skills list | get [name] | path [name]`, over the two packaged
  bundles `core` and `hosting`. No HQ command writes a skill to disk: the Go
  program's `skills install` and `setup`, which hand-wrote an agent stub and
  symlinked `~/.claude/skills/novamira` at it, are deleted rather than ported.
- `novamira-hq doctor [--offline] [--fix]`: nine ordered checks with a
  `pass`/`warn`/`fail` severity and output-safe evidence. A produced report is a
  successful invocation whatever its status, `--offline` performs no network
  operation of any kind, and `--fix` may only repair private-path permissions and
  create the state directory.
- `novamira-hq update [--check]`: npm-only self-update. It reads the `latest`
  dist-tag of `@novamira/hq` over HTTPS — anonymously, carrying no cookie, token,
  profile, credential, provider or telemetry data — and installs with
  `npm install --global --ignore-scripts` or the Bun global equivalent. The Go
  program's GitHub release download, `checksums.txt` verification, archive
  extraction and in-place executable replacement are deleted, not ported, along
  with the `upgrade` alias.
- A background release notice, at most one registry request per 24 hours, cached
  in `state/update-check.json` under HQ's own namespace. It is suppressed —
  request and state write included — by `--quiet`, `--json`,
  `NOVAMIRA_HQ_UPDATE_CHECK=0`, `dashboard`, `doctor --offline`, and any
  invocation whose stderr is not a terminal.
- `install.sh` and `install.ps1`, published as GitHub release assets. They
  install the package with `--ignore-scripts`, smoke-test it with
  `novamira-hq doctor --offline`, and register the bundled agent skill through an
  exactly pinned `skills@1.5.18`. They then install `@novamira/cli` globally as
  a last step, so connected-state detection and the dashboard's Connect action
  work on a fresh machine. It is a separate global package and never a
  dependency of `@novamira/hq`: `NOVAMIRA_HQ_SKIP_SITE_CLI` skips the step, a
  failure is reported without failing the install, and neither script ever runs
  the `novamira` executable.
- The installers add `/Applications/Novamira HQ.app` on macOS when that folder
  is writable, otherwise falling back to `~/Applications`; a freedesktop menu
  entry under `${XDG_DATA_HOME:-~/.local/share}/applications` on Linux; and a
  **Novamira HQ** shortcut in the current user's Start Menu on Windows. Opening
  one runs `novamira-hq dashboard --open` using the exact HQ entry point and
  Node.js executable resolved at install time.
- `bun run package:acceptance`: packs the tarball, installs it into a throwaway
  prefix and exercises the installed executable offline. It runs on Linux, macOS
  and Windows in CI, and again in the release job against the published version.
