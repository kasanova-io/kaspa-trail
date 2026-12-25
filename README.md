# Kaspa Forensics

Follow payments and covenants on the Kaspa blockchain. Enter an address, a `.kas` name or a covenant transaction ID. A period and filters apply to the parties, transactions, network and covenant list. Tracing a covenant can go beyond that period.

## [LIVE DEMO](https://forensics.kasanova.app)

![License](https://img.shields.io/badge/license-MIT-green)

## Features

- **Timeline** — Lanes are time, bands are payments, and overlapping payments look brighter. With your own node, amounts that the address still holds are drawn before their transactions are loaded. Drag on the balance below to select a period
- **Parties** — Ranked payers and recipients, based on net payments, so change is not counted as a transfer
- **Covenants (KIP-20)** — All states of a covenant are one party. Trace a covenant to its creation (genesis), check its ID, and find its unspent states
- **Network** — Force-directed graph (D3.js) of fund flows. Shows the 60 largest parties first
- **Protocol detection** — Classifies transactions by protocol: KAS, covenants, KRC20, KNS, KRC721, Kasia
- **Protocol filtering** — Filter the timeline, parties, transactions and network by protocol
- **Value-scaled nodes** — Node size reflects the KAS exchanged with the searched address
- **Directional edge coloring** — Amber for incoming, blue for outgoing, gray for third-party flows
- **Address type differentiation** — P2PK (circles) vs P2SH/script (diamonds) addresses
- **Entity identification** — Known exchange/service names from the Kaspa API + KNS primary domain resolution
- **Node expansion** — Select an address, then select "Add its transactions to the network" to load its newest 100 transactions
- **Address inspection** — Balance, transaction count, and the dates of the first and last transaction
- **KNS domain support** — Search by `.kas` domain name, view primary domains and domain holdings
- **KRC20 token holdings** — View token balances from the Kasplex API
- **Transaction list** — Scrollable TX list with protocol badges, timestamps, and explorer links
- **Minimap** — Live overview with viewport indicator, updates during simulation
- **Pattern detection** — Marks addresses that paid or were paid by five or more addresses in one transaction, and dust
- **Playback** — Replay the transaction history on the timeline
- **Path highlighting** — Find the shortest connection between two parties. It ignores direction and dates
- **Multiple layouts** — Clusters or ring
- **Export** — SVG and PNG of the network, CSV of the selected payments, JSON of the loaded transactions and network
- **Legend filtering** — Click legend items to highlight specific node/edge types
- **URL-based navigation** — Hash-based routing with browser back/forward support
- **Transaction caching** — In-memory TTL cache for immutable blockchain data

## Architecture

```
┌─────────────────────────┐     ┌──────────────────────────┐
│  Next.js Frontend       │────>│  FastAPI Backend          │
│  (D3.js force graph)    │     │  (API aggregation)       │
│  localhost:3001          │     │  localhost:8010           │
└─────────────────────────┘     └─────┬──────┬──────┬──────┘
                                      │      │      │
                                      v      v      v
                                  Kaspa    KNS    Kasplex
                                  API      API    + KCC API
```

The backend aggregates data from external APIs, detects protocols via script analysis and payload inspection, and builds the address interaction graph. The frontend renders it with D3.js force simulation.

### Caching

| Data | TTL | Rationale |
|------|-----|-----------|
| Transactions | 1 hour | Confirmed transactions do not change. A page of an address is reused only while its transaction count is the same |
| KRC20 operations | 5 min | New ops may appear for active addresses |
| Historical prices | 1 hour | Historical prices don't change |
| Current price | 60 sec | Refreshed frequently for accuracy |

### Provider limits

`api.kaspa.org` limits requests by the number of transactions returned. The page loads 100 transactions first, then up to 500 for each request. If the limit is reached, it shows when to try again. The page shows how many transactions are loaded and marks the period that is not. The provider has no index by covenant ID, so tracing starts from a transaction.

### Your own node

Set `KASPA_NODE_URL` to the wRPC JSON address of a synced mainnet node that runs with `--utxoindex`. The backend asks it first for:

- the balance
- the payments that the address still holds, which draws the history before `api.kaspa.org` has returned the payers
- whether a covenant output is unspent

If the node does not answer, `api.kaspa.org` supplies the balance and covenant status, and only loaded payments are drawn. A node cannot name the payer of an old payment, so `api.kaspa.org` is still required.

### Protocol Detection

Transactions are classified using a priority chain:

1. **Covenants** — Outputs or inputs carry a `covenant_id` (KIP-20)
1. **KRC20 oplist** — Kasplex API returns `{reveal_tx: "krc20:op:tick"}`
2. **Script analysis** — P2SH redeem scripts scanned for `OP_FALSE OP_IF` followed by protocol markers (`kasplex`, `kns`, `krc721`, `kspr`)
3. **Kasia payload** — Transaction `payload` field checked for `ciph_msg:1:` hex prefix
4. **Fee heuristics** — P2SH commit patterns with round KAS amounts (KNS/KRC20 fees)
5. **Default** — Plain KAS transfer

## Quick Start

### Prerequisites

- Python 3.13 with [uv](https://docs.astral.sh/uv/)
- Node.js 22+

### Install

```bash
make install
```

### Run (bare-metal)

```bash
make dev
```

This starts both servers:
- Frontend: http://localhost:3001
- Backend: http://localhost:8010

### Run (Docker)

```bash
cp .env.example .env  # first time only
make up               # Local development with hot reload
make up ENV=prod      # Production deployment
```

### Stop

```bash
make stop             # Bare-metal
make down             # Docker
```

## Development

### Backend

```bash
cd backend
make dev          # Start API server with hot reload
make test         # Run tests
make lint         # Check linting
make format       # Auto-format code
make quick-check  # Format + test
```

### Frontend

```bash
cd frontend
npm run dev       # Start dev server
npm run build     # Production build
npm run lint      # ESLint
```

### Docker Commands

```bash
make build            # Build images
make up               # Start (local dev, ports 8010 + 3001)
make up ENV=prod      # Start (production, behind reverse proxy)
make down             # Stop
make restart          # Restart
make logs             # All logs
make logs-backend     # Backend logs only
make logs-frontend    # Frontend logs only
make status           # Container status
make health           # Health check
make deploy ENV=prod  # Build + start + health check
make clean-docker     # Remove images and volumes
```

## Configuration

All configuration is via environment variables with sensible defaults:

### Backend

| Variable | Default | Description |
|----------|---------|-------------|
| `KASPA_API_URL` | `https://api.kaspa.org` | Kaspa REST API base URL |
| `KNS_API_URL` | `https://api.knsdomains.org/mainnet` | KNS domain API base URL |
| `KASPLEX_API_URL` | `https://api.kasplex.org` | Kasplex KRC20 API base URL |
| `KCC_API_URL` | `https://kcc-api-production.up.railway.app` | Registry of covenant token names |
| `COINGECKO_API_URL` | `https://api.coingecko.com/api/v3` | CoinGecko price API base URL |
| `CORS_ORIGINS` | `http://localhost:3000,http://localhost:3001` | Comma-separated allowed origins |
| `REQUEST_TIMEOUT` | `30.0` | HTTP client timeout in seconds |

### Frontend

| Variable | Default | Description |
|----------|---------|-------------|
| `BACKEND_URL` | `http://localhost:8010` | Backend API URL for the Next.js proxy |

### Makefile

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `8010` | Backend server port (bare-metal) |
| `ENV` | `local` | Environment: `local` or `prod` |

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/health` | Health check |
| `GET` | `/api/address/{address}/graph?tx_limit=100&tx_offset=0` | Build address interaction graph |
| `GET` | `/api/address/{address}/info` | Basic address info (balance, tx count) |
| `GET` | `/api/address/{address}/details` | Full details (balance, timestamps, domains, tokens) |
| `GET` | `/api/address/{address}/unspent` | Payments still held by the address, from your own node. Empty without a node |
| `GET` | `/api/resolve/{domain}` | Resolve `.kas` domain to address |
| `GET` | `/api/transaction/{tx_id}/covenants` | Covenants used by a transaction |
| `GET` | `/api/covenant/{covenant_id}/lineage?direction=older&tx_id=` | A transaction and the covenant transactions before it. Use `direction=newer&state={tx_id}:{index}` to go forward |
| `GET` | `/api/price/range?from_ts=&to_ts=` | Historical KAS/USD prices |
| `GET` | `/api/price/current` | Current KAS/USD price |

## Tech Stack

- **Backend**: Python 3.13, FastAPI, httpx, Pydantic
- **Frontend**: Next.js 15, React 19, D3.js, Tailwind CSS 4
- **Graph**: D3.js force simulation with zoom, drag, and multiple layouts
- **External APIs**: [api.kaspa.org](https://api.kaspa.org), [api.knsdomains.org](https://api.knsdomains.org), [api.kasplex.org](https://api.kasplex.org), [CoinGecko](https://api.coingecko.com), KCC token registry
- **Deployment**: Multi-stage Docker, Docker Compose (local + production)

## License

[MIT](LICENSE)
