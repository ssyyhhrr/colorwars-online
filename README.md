<a name="readme-top"></a>
[![Contributors][contributors-shield]][contributors-url]
[![Forks][forks-shield]][forks-url]
[![Stargazers][stars-shield]][stars-url]
[![Issues][issues-shield]][issues-url]
[![Docker Pulls][docker-shield]][docker-url]
[![MIT License][license-shield]][license-url]

<!-- PROJECT LOGO -->
<div align="center">
  <a href="https://colorwars.online/">
    <img src="client/public/og-board.png" alt="A Color Wars board part-way through a four-player game" width="420">
  </a>
  <h3 align="center">Color Wars Online</h3>
  <p align="center">
    A bright chain-reaction board game for 2 to 8 players in the browser. Fill your circles, set off chain reactions and take over the whole board. Built with TypeScript, React and Socket.IO.
    <br />
    🌐 <a href="https://colorwars.online/">View Demo</a>
    ·
    🐛 <a href="https://github.com/ssyyhhrr/colorwars-online/issues">Report Bug</a>
    ·
    ✨ <a href="https://github.com/ssyyhhrr/colorwars-online/issues">Request Feature</a>
  </p>
</div>

---

<!-- TABLE OF CONTENTS -->
<details>
  <summary>Table of Contents</summary>
  <ol>
    <li><a href="#about-the-project">About The Project</a></li>
    <li><a href="#usage">Usage</a></li>
    <li><a href="#self-hosting">Self-hosting</a></li>
    <li><a href="#contributing">Contributing</a></li>
    <li><a href="#license">License</a></li>
    <li><a href="#contact">Contact</a></li>
  </ol>
</details>

---

<!-- ABOUT THE PROJECT -->

<a name="about-the-project"></a>

## 🎨 About The Project

<p float="left">
  <img src=".github/screenshots/desktop.png" height="400" alt="A four-player game on a desktop" />
  <img src=".github/screenshots/phone.png" height="400" alt="The same game on a phone" />
</p>

Color Wars Online is a real-time multiplayer take on the chain-reaction game. Everyone starts with a single circle; on your turn you add a dot to one of your own. A circle that reaches four dots bursts, throwing a dot into each neighbour and capturing it, and a captured circle that reaches four bursts too. Lose every circle and you're out. Take the whole board and you win.

- **Rooms:** create one and share its four-character code or invite link. Up to 8 players, and anyone who arrives after the start can watch.
- **Free-for-all or teams**, with an optional chess-style clock for each player.
- **Tournaments:** play a cup over several rounds with a points leaderboard.
- **Map shapes:** square, diamond, circle, cross, donut or heart boards.
- **Power-ups:** in chaos mode, Overload, Shockwave, Mutiny, Wildfire, Crater and Quake drop onto the board.
- **Premoves:** line up your next move while you wait, and it plays itself when your turn comes round.
- **Rejoin:** a dropped connection or a closed tab keeps your seat for a while.

It works on phones and desktops, and a link to a room shows who is hosting it when it's pasted into Discord or another chat.

---

<!-- USAGE -->

<a name="usage"></a>

## 🚀 Usage

Visit [https://colorwars.online/](https://colorwars.online/), pick a name and create a room. There's nothing to install and no sign-up.

---

<!-- SELF-HOSTING -->

<a name="self-hosting"></a>

## 🐳 Self-hosting

Color Wars Online runs as a single Docker container with no database: rooms live in memory. A Docker image is published to [Docker Hub](https://hub.docker.com/r/syhr/colorwars-online) (`latest`, plus one tag per commit to `main`).

```sh
docker run -d --name colorwars-online -p 3001:3001 --restart unless-stopped syhr/colorwars-online
```

Or with Docker Compose:

```yaml
services:
  colorwars-online:
    image: syhr/colorwars-online
    container_name: colorwars-online
    ports:
      - "3001:3001"
    restart: unless-stopped
```

- **Put a reverse proxy in front** for HTTPS, at the root of the site. It must pass WebSocket upgrades through on `/socket.io/`.
- **`GET /healthz`** reports health.
- **Restarting the container ends every game in progress**, since rooms are not saved. Open tabs reload themselves onto the new build.
- **Settings** are environment variables:

| Variable | Default | Meaning                                                                                |
| -------- | ------- | -------------------------------------------------------------------------------------- |
| `PORT`   | `3001`  | Listening port. If unset outside Docker, the server tries the next port when it's busy |

[`compose.yaml`](compose.yaml) is the deployment for colorwars.online: the container joins an existing Docker network shared with the reverse proxy and publishes no ports on the host.

---

<!-- CONTRIBUTING -->

<a name="contributing"></a>

## 🤝 Contributing

If you have a suggestion that would make this better, please fork the repo and create a pull request. You can also simply open an issue with the tag "enhancement".

Don't forget to give the project a star! Thanks again!

1. Fork the Project
2. Create your Feature Branch (`git checkout -b feature/AmazingFeature`)
3. Commit your Changes (`git commit -m 'Add some AmazingFeature'`)
4. Push to the Branch (`git push origin feature/AmazingFeature`)
5. Open a Pull Request

To run it locally you need Node.js 24 or newer:

```sh
npm ci
npm run dev    # http://localhost:5173, with the game server behind it
npm test       # format, lint, typecheck, build, the server suite and the browser tests
```

The browser tests need `npx playwright install --with-deps chromium` once. `npm run build && npm start` serves the production build on port 3001, and `npm run screenshot` redraws the pictures above.

---

<!-- LICENSE -->

<a name="license"></a>

## 📄 License

Distributed under the MIT License. See `LICENSE` for more information.

Inspired by "Color Wars" from the [1 2 3 4 Player Games](https://apps.apple.com/us/app/1-2-3-4-player-games/id1635978552) app. Color Wars Online is an unofficial fan project, not associated with that app or its developers.

---

<!-- CONTACT -->

<a name="contact"></a>

## 📬 Contact

Rhys Bishop - [https://sy.hr/](https://sy.hr/) - mail@rhysbi.shop

Project Link: [https://github.com/ssyyhhrr/colorwars-online](https://github.com/ssyyhhrr/colorwars-online)

<!-- MARKDOWN LINKS & IMAGES -->
<!-- https://www.markdownguide.org/basic-syntax/#reference-style-links -->

[contributors-shield]: https://img.shields.io/github/contributors/ssyyhhrr/colorwars-online.svg?style=for-the-badge
[contributors-url]: https://github.com/ssyyhhrr/colorwars-online/graphs/contributors
[forks-shield]: https://img.shields.io/github/forks/ssyyhhrr/colorwars-online.svg?style=for-the-badge
[forks-url]: https://github.com/ssyyhhrr/colorwars-online/network/members
[stars-shield]: https://img.shields.io/github/stars/ssyyhhrr/colorwars-online.svg?style=for-the-badge
[stars-url]: https://github.com/ssyyhhrr/colorwars-online/stargazers
[issues-shield]: https://img.shields.io/github/issues/ssyyhhrr/colorwars-online.svg?style=for-the-badge
[issues-url]: https://github.com/ssyyhhrr/colorwars-online/issues
[license-shield]: https://img.shields.io/github/license/ssyyhhrr/colorwars-online.svg?style=for-the-badge
[license-url]: https://github.com/ssyyhhrr/colorwars-online/blob/main/LICENSE
[docker-shield]: https://img.shields.io/docker/pulls/syhr/colorwars-online.svg?style=for-the-badge
[docker-url]: https://hub.docker.com/r/syhr/colorwars-online
