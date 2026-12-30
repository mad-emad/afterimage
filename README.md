![View once. View again. A view-once photo message leaves a glowing trail that ends in the saved picture, a drawn portrait in green light.](.github/og.jpg)

# Afterimage

Afterimage saves the view-once photos, videos and voice notes you get on WhatsApp, on your own computer. Link your phone once. While it runs, it sorts new messages by person, keeps each one covered until you open it, and sends a copy to your own chat so you can open it on your phone.

> **Afterimage is unofficial.** It is not made by, connected to or approved by WhatsApp or Meta. WhatsApp's terms do not allow apps like this one, and WhatsApp may restrict or ban an account that uses it. Read the [disclaimer](DISCLAIMER.md) before you link your phone.

## Start

You need [Node.js](https://nodejs.org) 22.13 or newer. Clone this repository, or download and unzip it. Then, in its folder, run:

```
npm start
```

That installs what is missing, starts Afterimage and opens the page. Choose **WhatsApp** or **WhatsApp Business**, whichever is on your phone, then scan the code from there: **Linked devices**, then **Link a device**. Next time the same command connects without a code. Stop it with `Ctrl+C`.

![The first screen: a code to scan with your phone](.github/link.webp)

## Terminal only

Run `npm start -- --cli` from this checkout. This starts no browser or HTTP server. The first time, choose a private folder and scan the terminal QR code from **Linked devices** on your phone. Use `--business` for WhatsApp Business. Run the same command again to reconnect. Stop with Ctrl+C.

When installed as an npm package, `viewalways` is shorthand for `wa-afterimage --cli`. Use `viewalways --dir "D:\Private Media"` to choose a different folder for future files. Run `viewalways --help` for options.

Each chat has a folder with a short ID so two people with the same name stay separate. Inside it, **Photos**, **Videos** and **Voice notes** contain files named by UTC message time and ID. The CLI skips profile pictures and sending copies to your own chat.

The CLI has its own linked session in `~/.afterimage/cli` (or `AFTERIMAGE_DIR/cli`). Keep that folder private. The media folder contains ordinary, unencrypted files. Only save content with permission. Link once in an interactive terminal before running unattended. QR codes are never printed to redirected output. To unlink, remove this device from **Linked devices** on your phone.

## What it saves

- **Messages that arrive while it runs** are saved at once. You do not have to reply or open anything.
- **Messages you have not opened yet** can still be saved, also when they came before you linked or while Afterimage was closed. It asks your phone for them when it connects.
- **Messages you have already opened** are gone. WhatsApp deletes them from your phone, so Afterimage does not list them.
- WhatsApp also deletes messages that stay unopened for 14 days.

![Saved messages: people on the left, their covered photos, videos and voice notes on the right](.github/inbox.webp)

## On your phone

Each message it saves also goes to the chat you have with yourself on WhatsApp, as an ordinary photo, video or voice note with the name of the sender. You can open it there as often as you like. Nobody else gets it.

- **To turn this off,** switch off **Send to my own chat** in the menu. You can do that before you link, too. In a narrow window the switch is under the code.
- **The copy is an ordinary message.** It shows on all your linked devices, it can be in your chat backup and your phone may add it to your gallery. Deleting a message in Afterimage does not delete its copy.
- WhatsApp usually does not notify you about messages you send yourself.

## Your data

- **Everything stays on your computer,** except the copies above. Files, names, profile pictures and the WhatsApp session live in `.afterimage` in your home folder. The page is served to this computer only. Afterimage talks to WhatsApp and to nobody else. There is no account and no tracking.
- **That folder is private, and it is not encrypted.** Anyone who copies `session.db` can read your WhatsApp. Do not share it or put it in a synced folder.
- **To remove everything,** choose **Unlink this phone** in the menu, stop Afterimage, then delete `.afterimage` and this folder.

## When something goes wrong

Open **Activity** on the page. It shows the connection, every step of every message, and errors with their codes. **Copy report** leaves out names, shortens phone numbers and hides the name of your home folder, so you can paste it into an issue.

If WhatsApp asks for a newer version, get the latest Afterimage and run `npm start` again. Your saved messages are kept.

These settings are optional:

| Setting | What it does |
| --- | --- |
| `PORT` | Use another port. The default is 4870 |
| `AFTERIMAGE_DIR` | Keep the data somewhere else |
| `NO_OPEN=1` | Do not open the browser |
| `DEBUG=1` | Write more detail to Activity |

On macOS and Linux, write them before the command: `PORT=5000 npm start`. In PowerShell: `$env:PORT=5000; npm start`.

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) explains how the code is laid out and how to change the page. Report security problems in private, as [SECURITY.md](SECURITY.md) describes.

## Credits

Connects to WhatsApp with [Baileys](https://github.com/WhiskeySockets/Baileys). Started from an idea in [vublich/wa-bot](https://github.com/vublich/wa-bot). Set in [Onest](https://github.com/simpals/onest) and [IBM Plex Sans Arabic](https://github.com/IBM/plex), both under the [Open Font License](public/licenses/fonts.txt). Icons are from the free [Hugeicons](https://hugeicons.com) set, under the [MIT License](public/licenses/icons.txt). The glass is [Glass Surface](https://reactbits.dev/components/glass-surface) by David Haz, from React Bits. The portrait in the picture at the top is by [kiberstalker on Pixabay](https://pixabay.com/illustrations/woman-young-young-woman-girl-black-8725575/), recoloured. Packages inside the page are listed with their licenses in [packages.md](public/licenses/packages.md).

## License

Afterimage is under the [MIT License](LICENSE), except `web/react-bits/` and its built copy in `public/assets/`. That component is under [MIT with the Commons Clause](public/licenses/react-bits.txt): you may use it as part of this app or your own, but not sell or redistribute it by itself. The portrait inside `.github/og.jpg` stays under the [Pixabay Content License](https://pixabay.com/service/license-summary/).
