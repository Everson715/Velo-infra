# VELO — Infraestrutura, API Gateway & Orquestração (`Velo-infra`)

Repositório central de infraestrutura, roteamento perimetral (API Gateway Nginx), isolamento de redes Docker, provisionamento de bancos de dados dedicados (*Database per Service*) e testes E2E integrados do ecossistema **VELO**.

---

## Visão Geral & Topologia

O ecossistema VELO segue uma arquitetura **poliglota de microsserviços** com **Zero Trust interno** e **ponto único de entrada**. O [docker-compose.yml](./docker-compose.yml) sobe **12 containers** coordenados com `healthcheck` e `depends_on: condition: service_healthy`, segmentados em **3 redes Docker isoladas**:

- **`public-net`**: contém **exclusivamente** o `nginx-gateway` (único container com porta publicada no host: `${GATEWAY_PORT:-80}:80`).
- **`internal-net`**: rede privada que conecta o `nginx-gateway` aos 5 microsserviços (tráfego REST, WebSocket e validação interna de JWT via JWKS e `/auth/verify`).
- **`db-net` (`internal: true`)**: rede estritamente isolada sem rota externa, conectando os microsserviços aos seus **5 servidores PostgreSQL dedicados** e ao **Redis dedicado** da telemetria.

---

## Diagrama de Arquitetura e Redes (UML Componentes / Fluxo)

```mermaid
flowchart LR
    subgraph PUBLIC["01. PUBLIC-NET (Acesso Externo)"]
        Mobile["Velo-mobile-app\n(React Native / Secure Storage)"]
        GW["Nginx API Gateway\n(velo-nginx :80)\nCORS · Rate Limit · JSON Logs · X-Correlation-ID"]
        Mobile -->|"HTTP/WS :80"| GW
    end

    subgraph INTERNAL["02. INTERNAL-NET (Rede Privada de Serviços)"]
        ID["identity-driver\n(PHP 8.4 / Laravel :8000)\nIdP RS256 · /auth/certs · /auth/verify"]
        TM["trip-matching\n(NestJS / Prisma :3000)\nJWKS Assíncrono · State Machine"]
        TT["tracking-telemetry\n(Fastify / WS :3003)\nRS256 · GEO · Pub/Sub"]
        PF["payment-finance\n(Java 17 / Spring :8080)\nValidação Síncrona /auth/verify"]
        RR["review-rating\n(NestJS / TypeORM :3004)\nJWKS Assíncrono · RBAC"]

        GW -->|"auth · users · drivers · me"| ID
        GW -->|"match · trips · pricing · routes"| TM
        GW -->|"tracking · telemetry (HTTP/WS)"| TT
        GW -->|"payments · wallets · transactions"| PF
        GW -->|"reviews · ratings · reports"| RR

        TM -.->|"GET /api/v1/auth/certs (JWKS)"| ID
        RR -.->|"GET /api/v1/auth/certs (JWKS)"| ID
        TT -.->|"GET /api/v1/auth/public-key"| ID
        PF -->|"GET /api/v1/auth/verify (Blacklist)"| ID
        TM -->|"POST /api/v1/payments/capture"| PF
    end

    subgraph DB["03. DB-NET (internal: true — Sem Acesso Externo)"]
        DB_ID[("velo-postgres-identity\nvelo_identity")]
        DB_TM[("velo-postgres-trips\nvelo_trips")]
        DB_TT[("velo-postgres-tracking\nvelo_tracking")]
        REDIS[("velo-redis-telemetry\nRedis 7 GEO/PubSub")]
        DB_PF[("velo-postgres-payments\nvelo_payments")]
        DB_RR[("velo-postgres-reviews\nvelo_reviews")]

        ID --> DB_ID
        TM --> DB_TM
        TT --> DB_TT
        TT --> REDIS
        PF --> DB_PF
        RR --> DB_RR
    end
```

### Diagrama UML de Sequência — Fluxo Integrado de Corrida e Segurança Híbrida

```mermaid
sequenceDiagram
    actor C as Cliente / Mobile
    participant GW as Nginx Gateway
    participant ID as identity-driver (IdP)
    participant TM as trip-matching
    participant PF as payment-finance

    C->>GW: POST /api/v1/auth/login
    GW->>ID: Encaminha login (Rate Limited)
    ID-->>C: 200 OK { access_token (RS256), refresh_token }

    C->>GW: POST /api/v1/match/request (Bearer JWT)
    GW->>TM: Proxy + X-Correlation-ID
    TM->>ID: GET /api/v1/auth/certs (cache JWKS)
    TM-->>C: 201 Created { id, status: SEARCHING }

    Note over TM,PF: Ao finalizar a viagem (PATCH /match/trip/:id/complete)
    TM->>PF: POST /api/v1/payments/capture (Bearer JWT + X-Idempotency-Key)
    PF->>ID: GET /api/v1/auth/verify (Validação síncrona + Blacklist)
    ID-->>PF: 200 OK { valid: true, user_id, roles }
    PF-->>TM: 200 OK { status: CAPTURED }
```

---

## Estrutura de Diretórios

```text
Velo-infra/
├── docker-compose.yml          # Orquestração dos 12 containers, 3 redes e healthchecks
├── .env.example                # Modelo de variáveis de ambiente
├── .gitignore
├── nginx/
│   └── nginx.conf              # Regras de roteamento, CORS, rate limit, WS e logs JSON
├── e2e-tests/
│   ├── package.json            # Suite Jest E2E contra o API Gateway
│   ├── utils/apiClient.js      # Cliente HTTP com helper de login e X-Correlation-ID
│   └── tests/
│       ├── identity.test.js    # IAM, JWKS, bloqueio /auth/verify, RBAC 401/403
│       ├── trip.test.js        # Ciclo de vida da corrida, CAS 409, RBAC
│       ├── telemetry.test.js   # Posição GPS, nearby drivers, 401/403/404
│       ├── payment.test.js     # Métodos, authorize, capture idempotente, balance
│       └── review.test.js      # Reviews, bloqueio Base64 falso, IDOR e moderação ADMIN
└── init_services.sh            # Script auxiliar de bootstrap dos repositórios irmãos
```

---

## Matriz de Roteamento do API Gateway (`nginx/nginx.conf`)

| Prefixo no Gateway | Serviço Destino | Porta Interna | Observações |
|---|---|---|---|
| `GET /health` | `nginx-gateway` | `80` | Healthcheck do Gateway (`200` JSON) |
| `/api/v1/auth/verify`, `/api/v1/auth/public-key` | **Bloqueado (`403`)** | — | Endpoints estritamente internos (`internal-net`) |
| `POST /api/v1/auth/login` | `identity-driver` | `8000` | Protegido por `limit_req` (`10r/m`, `burst=10`) |
| `/api/v1/(auth\|users\|drivers\|me)(/.*)?` | `identity-driver` | `8000` | Inclui `GET /api/v1/auth/certs` (JWKS público) |
| `/api/v1/(match\|matches\|trips\|pricing\|routes\|estimates)(/.*)?` | `trip-matching` | `3000` | Validação assíncrona via JWKS |
| `/api/v1/(tracking\|telemetry)(/.*)?` | `tracking-telemetry-service` | `3003` | `rewrite` remove `/api/v1`; suporte WebSocket (`600s`) |
| `/api/v1/(payments\|wallets\|transactions)(/.*)?` | `payment-finance-service` | `8080` | Validação síncrona via `/auth/verify` |
| `/api/v1/(reviews\|ratings\|reports)(/.*)?` | `review-rating-service` | `3004` | Validação assíncrona via JWKS |

---

## Pré-requisitos e Instalação

1. **Docker** e **Docker Compose v2+** instalados.
2. Clone todos os repositórios irmãos na mesma pasta pai:
   ```bash
   git clone https://github.com/Everson715/Velo-infra.git
   git clone https://github.com/Everson715/Velo-identity-driver-service.git
   git clone https://github.com/Everson715/Velo-trip-matching-service.git
   git clone https://github.com/Everson715/Velo-tracking-telemetry-service.git
   git clone https://github.com/Everson715/Velo-payment-finance-service.git
   git clone https://github.com/Everson715/Velo-review-rating-service.git
   git clone https://github.com/Everson715/Velo-mobile-app.git
   ```

## Variáveis de Ambiente

Copie `.env.example` para `.env` (opcional — o Compose possui defaults funcionais para ambiente local):

```bash
cp .env.example .env
```

Principais chaves: `GATEWAY_PORT` (padrão `80`), `JWT_ISSUER` (`velo-identity`), `JWT_AUDIENCE` (`velo-ecosystem`) e credenciais isoladas `*_DB_NAME`, `*_DB_USER`, `*_DB_PASSWORD` para cada um dos 5 bancos.

## Como Subir e Validar

```bash
# Build e subida coordenada de todos os 12 containers
docker compose up -d --build

# Caso a porta 80 já esteja ocupada no host:
GATEWAY_PORT=8088 docker compose up -d --build

# Verificar saúde de todos os containers (12/12 healthy)
docker compose ps

# Testar healthcheck e JWKS via Gateway
curl -s http://localhost/health
curl -s http://localhost/api/v1/auth/certs
```

### Contas Seeded para Demonstração
Criadas automaticamente pelo `DatabaseSeeder` do `identity-driver`:
- **Admin:** `admin@velo.com` / `Password123!`
- **Motorista:** `driver@velo.com` / `Password123!`
- **Passageiro:** `passenger@velo.com` / `Password123!`

---

## Testes E2E Integrados (`e2e-tests`)

```bash
cd e2e-tests
npm install
GATEWAY_URL=http://localhost npm test
# ou GATEWAY_URL=http://localhost:8088 npm test
```
Executa **5 suites (18 testes)** passando pelo Gateway real, cobrindo `200`/`201`, `401` (ausente/adulterado/Base64 falso), `403` (RBAC/IDOR/endpoints internos), `404` JSON, `409` (lock concorrente) e propagação de `X-Correlation-ID`.
