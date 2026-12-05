# VELO — Infraestrutura, API Gateway & Orquestração (`Velo-infra`)

Repositório central de infraestrutura, roteamento perimetral (API Gateway Nginx), isolamento de redes, bancos de dados dedicados (*Database per Service*) e testes E2E do ecossistema **VELO**.

## Arquitetura de Redes e Containers

O [docker-compose.yml](./docker-compose.yml) sobe **12 containers** coordenados com `healthcheck` e `depends_on: condition: service_healthy`, distribuídos em **3 redes Docker isoladas**:

- **`public-net`**: expõe **exclusivamente** o `nginx-gateway` (único ponto de entrada na porta `80`, configurável via `GATEWAY_PORT`).
- **`internal-net`**: tráfego privado REST/WS entre o Gateway e os 5 microsserviços.
- **`db-net` (`internal: true`)**: rede estritamente isolada contendo os **5 servidores PostgreSQL dedicados** (`velo-postgres-identity`, `velo-postgres-trips`, `velo-postgres-tracking`, `velo-postgres-payments`, `velo-postgres-reviews`) e o **Redis dedicado** (`velo-redis-telemetry`). Nenhuma porta de banco ou microsserviço é publicada no host.

## Microsserviços Orquestrados

| Serviço | Stack | Banco Dedicado | Validação JWT | Prefixo no Gateway |
|---|---|---|---|---|
| `identity-driver` | PHP 8.4 / Laravel 13 | `velo-postgres-identity` | IdP RS256 + JWKS + Blacklist | `/api/v1/{auth,users,drivers,me}` |
| `trip-matching` | Node 20 / NestJS 10 / Prisma | `velo-postgres-trips` | Assíncrona via JWKS (`/auth/certs`) | `/api/v1/{match,trips,pricing,routes,estimates}` |
| `tracking-telemetry-service` | Node 20 / Fastify 5 / WS | `velo-postgres-tracking` + `velo-redis-telemetry` | RS256 + `iss`/`aud` | `/api/v1/{tracking,telemetry}` (REST + WS) |
| `payment-finance-service` | Java 17 / Spring Boot 3.2 | `velo-postgres-payments` | Síncrona via `/auth/verify` (blacklist em tempo real) | `/api/v1/{payments,wallets,transactions}` |
| `review-rating-service` | Node 20 / NestJS 11 / TypeORM | `velo-postgres-reviews` | Assíncrona via JWKS (`/auth/certs`) | `/api/v1/{reviews,ratings,reports}` |

## Recursos do API Gateway (`nginx/nginx.conf`)
- **Logs estruturados em JSON** (`json_combined`) com propagação e retorno do header `X-Correlation-ID`.
- **Bloqueio perimetral (`403`)** dos endpoints internos `/api/v1/auth/verify` e `/api/v1/auth/public-key` (acessíveis apenas pela `internal-net`).
- **Rate limit** em `POST /api/v1/auth/login` (`limit_req_zone`), headers de segurança (`X-Content-Type-Options`, `X-Frame-Options`, `server_tokens off`) e suporte a **WebSocket** (`Upgrade`/`Connection`) para `/api/v1/tracking/stream/*`.

## Como Subir o Ecossistema

```bash
# Opcional: copie .env.example para .env e ajuste variáveis (ex.: GATEWAY_PORT)
cp .env.example .env

# Build e inicialização coordenada de todos os 12 containers
docker compose up -d --build

# Verificar saúde de todos os containers
docker compose ps

# Healthcheck do Gateway
curl http://localhost/health
```

> Caso a porta `80` já esteja em uso no host, suba com: `GATEWAY_PORT=8088 docker compose up -d`

## Contas Seeded (Ambiente de Demo)
Criadas automaticamente no boot do `identity-driver`:
- **Admin:** `admin@velo.com` / `Password123!`
- **Motorista:** `driver@velo.com` / `Password123!`
- **Passageiro:** `passenger@velo.com` / `Password123!`

## Testes E2E (Gateway → Microsserviços)

```bash
cd e2e-tests
npm install
GATEWAY_URL=http://localhost npm test
# ou GATEWAY_URL=http://localhost:8088 npm test
```
Cobre autenticação RS256, claims JWT (`sub`, `iss`, `aud`, `exp`, `jti`, `roles`), RBAC (`401`/`403`), IDOR (`403`), máquina de estados da corrida, lock otimista (`409`), telemetria geoespacial, captura idempotente de pagamentos e moderação de avaliações.
