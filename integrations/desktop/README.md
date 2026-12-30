# Nerve for macOS

This optional Electron app opens **an existing Nerve server** in its own window. It does not install a gateway, run a local server or copy your browser cookies. If you don't have a server, [set up Nerve](../../docs/INSTALL.md) first.

## Install on an Apple silicon Mac

Use native arm64 Node.js 22.12 or newer and the macOS command line tools. From the repository root:

```sh
cd integrations/desktop
npm ci
npm run install:mac
open ~/Applications/Nerve.app
```

Enter the Nerve address you trust, for example `https://nerve.example.com` or `http://localhost:3080`. Do not enter a gateway WebSocket address, password or token. Sign in to Nerve inside the app. HTTPS needs a certificate your Mac trusts. HTTP works only on `localhost`, `127.0.0.1` and `[::1]`.

Choose **View → Change Server** to switch servers. If the server is unreachable, Nerve retries every ten seconds. Edit the address to stop retries, or press **⌘R** to reconnect now. **⌘R** also loads a newer version after a server update. External web links open in your browser. Only the Nerve server can use the microphone or copy text to the clipboard, and it cannot read the clipboard.

## Update or remove

Quit Nerve and move `~/Applications/Nerve.app` to the Trash. To update, run the install steps again from the updated checkout. The installer will not replace an existing app. The server address, cookies and local preferences stay in the app's user data on this Mac. Sign out before removing the app on a shared Mac.

## Build without installing

Run `npm test` to check the server address, navigation and permission rules, then `npm run package` to create `dist/Nerve-darwin-arm64/Nerve.app`. The build signs the bundle locally and verifies it with `codesign`. It is not notarized for distribution. No Electron dependencies are needed for the web app or server.
