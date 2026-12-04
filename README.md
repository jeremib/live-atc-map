# Live ATC Map

Pick an airport → listen to its LiveATC feeds → watch the traffic on a live airport diagram. Optionally, transcribe the
radio with a local Whisper model and highlight the aircraft being talked to.

![Live ATC Map at JFK: Tower and Ground feeds playing, live traffic on the airport diagram, and Swiss 14V highlighted on the map after Tower calls it in the transcript](docs/screenshot.png)

## Launch

**Requirements:** [Node.js](https://nodejs.org) 18 or newer. No `npm install` needed — there are no dependencies.

```sh
git clone git@github.com:jeremib/live-atc-map.git
cd live-atc-map
npm start
```

Open **http://localhost:3000**. The first start downloads airport and runway data (~17 MB from OurAirports) into
`data/`, which takes a few seconds; later starts are instant.

| Command | What it does |
|---|---|
| `npm start` | Run the server on port 3000 |
| `PORT=8080 npm start` | Run on another port |
| `npm run dev` | Run and restart automatically when server files change |
| `npm run setup-whisper` | One-time setup for the optional transcription feature ([below](#optional-highlight-whos-talking-local-whisper)) |

Stop the server with `Ctrl+C`.

## Using it

- **Pick an airport:** type an ICAO/IATA code, name or city in the search box (press `/` to jump there), or open a
  direct link such as `http://localhost:3000/#KJFK`.
- **Listen:** press ▶ on any frequency. Several can play at once, each with its own volume and **L ↔ R** pan slider
  (double-click to center; **Center all** resets every feed). If a feed isn't found automatically, paste its LiveATC
  link (e.g. `https://www.liveatc.net/hlisten.php?mount=ktys&icao=ktys`) into **Add feed**.
- **Watch traffic:** aircraft are colored by altitude; click one (or a row in the Traffic list) for details. Use
  **Range** and **Below** to filter, and the map controls to switch **Diagram/Satellite** or hide trails and tags.

## How it works

| Piece | Source | Notes |
|---|---|---|
| Airports & runways | [OurAirports](https://ourairports.com/data/) CSVs | Downloaded into `data/` on first run |
| ATC audio | [LiveATC.net](https://www.liveatc.net) | Server probes `/<icao>_<position>.pls` playlists (twr, gnd, del, app, dep, atis…) since LiveATC's search is behind Cloudflare. Results cached 7 days in `data/feeds-cache.json`. The browser streams audio straight from LiveATC. Feeds with non-standard names can be added by name in the UI. |
| Traffic | [adsb.fi](https://adsb.fi) open data (fallback [adsb.lol](https://adsb.lol), which caps anonymous use at 500 req/day) | Polled every 3 s; positions are dead-reckoned between polls. A source that rate-limits is skipped until its reset time. |
| Taxiways, aprons, gates | OpenStreetMap via Overpass | Cached forever per airport in `data/layout/`. Public Overpass servers are often busy, so it retries with backoff. |
| Weather | aviationweather.gov METAR | Cached 5 min |

Basemaps: Esri dark gray canvas ("Diagram") and Esri World Imagery ("Satellite").

## Optional: highlight who's talking (local Whisper)

Needs macOS with [Homebrew](https://brew.sh) (Apple Silicon recommended). On other systems, install `whisper-server`
from [whisper.cpp](https://github.com/ggml-org/whisper.cpp) and `ffmpeg` yourself, and put a `ggml-*.bin` model in `models/`.

```sh
npm run setup-whisper   # brew install whisper-cpp (+ ffmpeg) and download ggml-large-v3-turbo-q5_0 (~575 MB) into models/
npm start               # restart if it was already running
```

Then tick **Transcribe** in the Frequencies panel and play a feed. For each feed you're playing, the server opens its own
connection to LiveATC, cuts the audio at squelch breaks (one clip per transmission), transcribes each clip with a local
`whisper-server`, and streams the text to the page. Callsigns in the text ("Delta fifteen twenty-eight", "Endeavor 5039",
"November 1 2 3 alpha bravo", "Cessna 3AB", readbacks like "…, 234") are matched to live traffic. The aircraft being
talked to or talking pulses amber on the map for ~9 s, and the transcript panel shows each transmission with clickable
callsign chips. Nothing leaves your machine except the LiveATC stream itself.

- Latency: transcription takes ~0.4 s per transmission on Apple Silicon, so highlights land within about a second of the
  speaker unkeying.
- `MODEL=base.en npm run setup-whisper` fetches a smaller, faster, less accurate model; the largest model in `models/`
  is used. `WHISPER_MODEL`, `WHISPER_SERVER` and `WHISPER_PORT` (default 8178) override the defaults.
- Callsign parsing lives in `public/callsign.js` (airline telephony table, spoken-number parsing); matching is
  best-effort: garbled audio, unknown airline names and aircraft outside the range filter won't match.
- Without whisper.cpp or a model the toggle is shown disabled and the rest of the app works as before.

LiveATC streams are for personal listening — see their terms before hosting this publicly.
