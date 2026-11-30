# Security Policy

## Reporting a vulnerability

Please do not report security problems in public issues. Instead, use GitHub's private vulnerability reporting:
go to the [Security tab](https://github.com/nihatcanco/couch-remote/security/advisories/new) of this repository and
choose **Report a vulnerability**.

Please include the extension version, your VS Code version, the steps to reproduce the problem and what an attacker
could achieve with it. I will acknowledge the report, keep you updated while it is investigated, and credit you in
the release notes if you wish.

## Supported versions

Security fixes are released for the latest version only.

## What counts as a vulnerability

The access token gives full control over Run & Debug and Source Control: whoever has it can start launch
configurations, evaluate code in the debugger, discard changes and push. So the most important guarantees are:

- Every request to the server needs the access token, except loading the web page and its icons.
- VS Code windows never send the token to each other or to any other program. They exchange messages sealed with a
  key derived from the token, so a program that pretends to be the server learns neither the token nor what the
  windows send.
- Opening a workspace or repository cannot start the server, change where it listens, or read the token.
- Text that VS Code, Git or a debugger shows on the web page, such as file and branch names, console output and
  variable values, cannot run code there.
- The server is off until the user starts it, or turns on `couchRemote.autoStart` in their own settings.

Anything that breaks one of these is in scope.

## Known limitations

These are part of the design and are explained in the README:

- The server uses plain HTTP. Someone who can watch or redirect the traffic between your device and your computer,
  for example on public Wi-Fi, can get the token. Use a VPN or an SSH tunnel on networks you do not trust.
- Anyone who has the URL with the token, or a device on which the web page stored it, has the same control as you.
  Regenerate the token if you think someone else has it.
- On a computer that other people can log in to at the same time, another user's program could take the port while
  no window serves it, and receive the token from a web page that reconnects. The web page stops reconnecting when you
  stop the server; close it when you are done.
