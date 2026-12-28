# Changelog
## 0.2.2 (2026-11-02)

- (@Voodoo2man) Added support for Node.js 22.19 and newer while retaining Node.js 24 and 26 CI coverage.
- (@Voodoo2man) Resolved the reported `qs` and `minimatch` development-dependency alerts.

## 0.2.1 (2026-10-28)

- (@Voodoo2man) Moved read and unread messages directly under inbox, renamed the unread count state to inbox.unread.count, and removed the redundant JSON state.
- (@Voodoo2man) Kept inbox refresh independent of timetable failures and replaced the local read toggle with a mark-as-unread button.

## 0.2.0 (2026-10-25)

- (@Voodoo2man) Raised the minimum Node.js, js-controller, and Admin requirements.
- (@Voodoo2man) Added the Ukrainian Admin translation.
- (@Voodoo2man) Added multi Student support and structure.
- (@Voodoo2man) Added upcoming exams
- (@Voodoo2man) Added read and unread inbox messages
- (@Voodoo2man) Added a manual full refresh button
- (@Voodoo2man) Improved timetable details
- (@Voodoo2man) Removed duplicate date states.

## 0.1.10 (2026-10-18)

- (@Voodoo2man) Improved configuration feedback, holiday names, and connection status; reduced routine login log messages; verified Node.js 26 compatibility; and migrated Dependabot auto-merging to the `pull_request` event.

## 0.1.9 (2026-10-15)

- (@Voodoo2man) Improved timetable data and reliability with comparisons, long names, and automatic re-authentication for expired sessions
- (@Voodoo2man) Added an inbox for unread messages.

## 0.1.8 (2026-10-14)

- (@Voodoo2man) Updated dynamic lesson names, migrated metadata for existing objects, and repaired legacy i18n names.

## 0.1.7 (2026-10-14)

- (@Voodoo2man) Improved ioBroker compliance, multilingual object names, shutdown handling, and state updates.
- (@Voodoo2man) Added regression tests and removed the historical object dump containing adapter data.

## 0.1.6 (2026-10-08)

- (@Voodoo2man) Improved school search feedback, mobile layout, and button behavior in the Admin interface.
- (@Voodoo2man) Added Ukrainian Admin translations and documented why the adapter uses a custom React configuration interface.

## 0.1.5 (2026-10-06)

- (@Voodoo2man) Fixed the empty adapter configuration page in ioBroker Admin.

## 0.1.3 (2026-10-05)

- (@Voodoo2man) Updated the adapter test dependency for repository review.

## 0.1.2 (2026-10-05)

- (@Voodoo2man) Improved WebUntis request timeouts and polling reliability.

## 0.1.1 (2026-09-12)

- (@Voodoo2man) Improved the rolling seven-day timetable and added weekly summary states. Date fields now contain date-only values and companion Unix timestamps in milliseconds.

## 0.1.0 (2026-09-11)

- (@Voodoo2man) Complete feature release with timetable data, holidays, readable lesson names, daily summaries, current and next lesson information, and the React administration interface.

## 0.0.2 (2026-09-11)

- (@Voodoo2man) Prepared the first Trusted Publishing release for npm.

## 0.0.1 (2026-09-11)

- (@Voodoo2man) Initial release with school search, secure login, timetable
  data, daily summaries, current and next lesson information, holidays,
  readable master-data names, and cleanup of unsupported legacy namespaces.

## 0.1.0 - 2026-09-11

- First complete feature release with timetable data, holidays, readable lesson names, daily summaries, current/next lesson states, and the React administration interface.

## 0.0.1 - 2026-09-09

- WebUntis school search via `schoolquery2` with result selection in the React Admin interface.
- Username/password connection test with classified errors and `info.connection`.
- Phase 1 foundation for additional WebUntis data points; timetable states are not yet included.
