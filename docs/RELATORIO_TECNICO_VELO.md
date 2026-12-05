# Relatório Técnico de Implementação: Ecossistema VELO

Este relatório formaliza a arquitetura de microsserviços, a separação tridimensional em camadas, a topologia de redes isoladas em Docker, o ecossistema de segurança (OIDC/JWT RS256, JWKS, validação síncrona contra Blacklist, RBAC e proteção contra IDOR), a documentação unificada de rotas expostas pelo API Gateway e a cobertura de testes automatizados do **Ecossistema VELO**.

---

## 1. Bibliotecas e Soluções Técnicas Adotadas

O ecossistema foi construído de forma **poliglota**, selecionando a pilha técnica mais adequada a cada contexto delimitado (*Bounded Context*):

- **`Velo-infra` (API Gateway & Orquestração):** Utiliza **Nginx 1.25** como proxy reverso perimetral (Camada 7) com suporte a HTTP/1.1, WebSocket (`Upgrade`/`Connection`), *rate limiting* no login, CORS restritivo, logs estruturados em JSON e propagação de `X-Correlation-ID`. A orquestração é feita por um único `docker-compose.yml` com **12 containers**, **3 redes isoladas** (`public-net`, `internal-net`, `db-net`), `healthcheck` em todos os serviços/bancos e **5 instâncias PostgreSQL 15 dedicadas + 1 Redis 7 dedicado** (*Database per Service* físico e lógico).
- **`Velo-identity-driver-service` (IAM / OIDC / Motoristas):** Desenvolvido em **PHP 8.4** sobre **Laravel 13**, utilizando **Argon2id** (`HASH_DRIVER=argon2id`) para hash de senhas, `firebase/php-jwt` para emissão/validação assimétrica **RS256**, geração de chaves RSA-2048 em runtime (volume persistente, nunca versionadas no Git), rotação de *refresh tokens* em banco (`refresh_tokens`) e blacklist de `jti` em tempo real.
- **`Velo-trip-matching-service` (Matching, Precificação & Rotas):** Construído com **Node.js 20 / NestJS 10 / TypeScript** e **Prisma ORM 5** conectado ao banco dedicado `velo_trips` (com migrations versionadas aplicadas no boot). Valida tokens RS256 assincronamente via **JWKS** (`jwks-rsa` + `passport-jwt`) com checagem de `iss`/`aud`, controla a máquina de estados da corrida com trava concorrente otimista (`updateMany` condicional) e integra-se sincronamente ao serviço financeiro na conclusão da corrida.
- **`Velo-tracking-telemetry-service` (Rastreamento & Telemetria Geoespacial):** Implementado com **Node.js 20 / Fastify 5 / TypeScript**, `@fastify/websocket`, `@fastify/jwt` (verificação RS256 em modo `secret: { public }`), **Zod**, **PostgreSQL 15 dedicado** (`velo_tracking`) e **Redis 7 dedicado** (`ioredis` com comandos `GEOADD`/`GEORADIUS` e Pub/Sub), emitindo logs estruturados em JSON via **Pino**.
- **`Velo-payment-finance-service` (Pagamentos, Carteira & Finanças):** Desenvolvido em **Java 17 / Spring Boot 3.2.4**, **Spring Security**, **Spring Data JPA** e **Spring Actuator**, conectado ao banco dedicado `velo_payments`. Realiza **validação síncrona de tokens** via `GET /api/v1/auth/verify` no IAM (checando revogação contra a Blacklist em tempo real), captura idempotente por `X-Idempotency-Key`, saque protegido por trava pessimista (`PESSIMISTIC_WRITE`) e logs estruturados em JSON (`logback-spring.xml`).
- **`Velo-review-rating-service` (Avaliações & Moderação):** Construído em **Node.js 20 / NestJS 11 / TypeScript**, **TypeORM**, `@nestjs/cache-manager` (cache isolado em memória) e `@nestjs/terminus`, conectado ao banco dedicado `velo_reviews`. Valida JWT RS256 via **JWKS** com `node:crypto` nativo, aplica RBAC (`PASSENGER`/`DRIVER`/`ADMIN`) e proteção contra IDOR em denúncias.
- **`Velo-mobile-app` (Cliente Móvel Unificado):** Desenvolvido em **React Native 0.86 / Expo 57 / TypeScript / React Navigation 7 / Axios**, consumindo exclusivamente o **API Gateway Nginx** e armazenando `jwt` e `refresh_token` de forma criptografada com **`expo-secure-store`** (Keychain no iOS / Keystore no Android), com renovação automática em `401` e revogação no logout.

---

## 2. Divisão de Camadas e Isolamento de Dados

Cada microsserviço respeita a separação tridimensional orientada a responsabilidades:

1. **Serviços de Aplicação (Controllers / Routes / Handlers / DTOs):** Recepcionam requisições REST HTTP ou conexões WebSocket, validam entrada sintaticamente via DTOs (`FormRequest` no Laravel, `ValidationPipe` + `class-validator` no NestJS, `Zod` no Fastify e Jakarta Validation `@Valid` no Spring Boot) e delegam para a camada interna.
2. **Serviços de Negócio (Domain / Use Cases / Rules):** Executam regras operacionais puras, como a máquina de estados da corrida (`SEARCHING → MATCHED → ARRIVED → IN_PROGRESS → COMPLETED | CANCELLED`), validação de salto GPS por Haversine e rejeição de timestamps obsoletos (`RN-001`), bloqueio de autoavaliação (`RN-001/RN-002`), captura idempotente e regras de saldo/saque da carteira.
3. **Serviços de Infraestrutura (Repositories / Clients / Security / Persistence):** Concentram acesso a bancos de dados dedicados via ORMs/drivers (`Eloquent`, `Prisma`, `pg`/`ioredis`, `Spring Data JPA`, `TypeORM`), emissão/validação criptográfica de JWT/JWKS, clientes HTTP internos (`PaymentIntegrationClient`, `JwtUtil`) e logs estruturados em JSON.

### Princípio do *Database per Service* (Isolamento Físico e de Credenciais)
Diferente de arquiteturas com banco compartilhado, cada microsserviço possui **seu próprio container PostgreSQL dedicado**, volume persistente isolado e **usuário/senha exclusivos** na rede `db-net` (`internal: true`):

| Microsserviço | Container de Banco / Cache | Database | Credencial Dedicada |
|---|---|---|---|
| `identity-driver` | `velo-postgres-identity` | `velo_identity` | `velo_identity_user` |
| `trip-matching` | `velo-postgres-trips` | `velo_trips` | `velo_trips_user` |
| `tracking-telemetry-service` | `velo-postgres-tracking` + `velo-redis-telemetry` | `velo_tracking` + Redis | `velo_tracking_user` |
| `payment-finance-service` | `velo-postgres-payments` | `velo_payments` | `velo_payments_user` |
| `review-rating-service` | `velo-postgres-reviews` | `velo_reviews` | `velo_reviews_user` |

Nenhum microsserviço consegue acessar dados de outro domínio diretamente; toda comunicação inter-serviços ocorre via HTTP interno na `internal-net`.

---

## 3. Modelagem de Segurança e Ciclo do Token JWT

O ecossistema adota postura **Zero Trust** interna com autenticação centralizada OIDC/JWT e autorização descentralizada:

- **Proxy Reverso Centralizado (Ponto Único de Entrada):** O Nginx (`velo-nginx`) é o único container conectado à `public-net` e o único com porta publicada no host (`80`). Todos os microsserviços e bancos ficam inacessíveis diretamente do host. Os endpoints internos `/api/v1/auth/verify` e `/api/v1/auth/public-key` são explicitamente bloqueados no Gateway com **HTTP 403**. O endpoint `POST /api/v1/auth/login` conta com *rate limiting* (`10r/m`, `burst=10`).
- **Emissão OIDC / JWT RS256:** O `identity-driver` assina tokens com **RS256** (chaves RSA-2048 geradas em runtime) contendo todas as claims obrigatórias: `sub`, `iss` (`velo-identity`), `aud` (`velo-ecosystem`), `iat`, `exp`, `jti` (UUID único para revogação), `role`, `roles` e `email`. Senhas são protegidas com **Argon2id** e o auto-cadastro bloqueia escalação de privilégio (`role` restrito a `in:passenger,driver`; tentativa de cadastrar `admin` retorna `422`).
- **Refresh Token com Rotação e Revogação (`Blacklist`):** `POST /api/v1/auth/refresh` valida o hash SHA-256 no PostgreSQL, revoga o token anterior e emite novo par; `POST /api/v1/auth/logout` inclui o `jti` na blacklist em cache até o `exp` e revoga os refresh tokens ativos.
- **Mecanismo Híbrido de Validação:**
  - **Validação Assíncrona (JWKS / Chave Pública):** `trip-matching-service`, `review-rating-service` (via `/api/v1/auth/certs`) e `tracking-telemetry-service` (via `/api/v1/auth/public-key`) validam assinatura RS256, `exp`, `iss` e `aud` localmente em memória sem sobrecarga de rede por requisição.
  - **Validação Síncrona (Blacklist em Tempo Real):** `payment-finance-service` consulta sincronamente `GET http://identity-driver:8000/api/v1/auth/verify` em cada chamada financeira, bloqueando instantaneamente (`401`) qualquer token revogado após logout.
- **RBAC e Proteção contra IDOR:** Cada microsserviço verifica o papel exigido para a rota (`PASSENGER`, `DRIVER`, `ADMIN`) e a titularidade do recurso (`passenger_id`, `driver_id`, `rated_id`), retornando **HTTP 401 Unauthorized** para token ausente/adulterado/expirado/revogado e **HTTP 403 Forbidden** para papel sem permissão ou tentativa de acesso a recurso de terceiros.

---

## 4. Diagrama de Arquitetura de Integração

![Arquitetura de Integração VELO](./arquitetura-velo.svg)

```mermaid
flowchart LR
    subgraph PUBLIC["01. PUBLIC-NET"]
        APP["Velo-mobile-app\n(React Native / Secure Storage)"]
        GW["API Gateway Nginx (:80)\nRate Limit · CORS · Logs JSON · Correlation-ID"]
        APP --> GW
    end

    subgraph INTERNAL["02. INTERNAL-NET"]
        ID["identity-driver (:8000)\nPHP 8.4 / Laravel · RS256 IdP"]
        TM["trip-matching (:3000)\nNestJS / Prisma · JWKS"]
        TT["tracking-telemetry (:3003)\nFastify / WS · RS256"]
        PF["payment-finance (:8080)\nJava 17 / Spring · /auth/verify"]
        RR["review-rating (:3004)\nNestJS / TypeORM · JWKS"]

        GW --> ID
        GW --> TM
        GW --> TT
        GW --> PF
        GW --> RR

        TM -.->|"JWKS /auth/certs"| ID
        RR -.->|"JWKS /auth/certs"| ID
        TT -.->|"/auth/public-key"| ID
        PF -->|"Síncrono /auth/verify"| ID
        TM -->|"POST /payments/capture"| PF
    end

    subgraph DB["03. DB-NET (internal: true)"]
        D1[("velo-postgres-identity")]
        D2[("velo-postgres-trips")]
        D3[("velo-postgres-tracking + Redis 7")]
        D4[("velo-postgres-payments")]
        D5[("velo-postgres-reviews")]

        ID --> D1
        TM --> D2
        TT --> D3
        PF --> D4
        RR --> D5
    end
```

### Detalhamento das Redes Isoladas (`docker-compose.yml`)
- **`public-net`**: expõe exclusivamente o `nginx-gateway` (`80:80`).
- **`internal-net`**: conecta o Gateway e os 5 microsserviços (REST, WebSocket, JWKS, `/auth/verify` e captura financeira).
- **`db-net` (`internal: true`)**: conecta exclusivamente os microsserviços aos seus bancos dedicados, sem saída externa e sem portas expostas ao host. Todos os containers de aplicação rodam com usuários **não-root** (`www-data`, `node`, `appuser`) e **multi-stage builds**.

---

## 5. Documentação Unificada de Rotas Expostas no API Gateway (`/api/v1`)

### 5.1. Contexto: Gestão de Identidades e Acesso (`identity-driver`)

| Método | Endpoint | Acesso / RBAC | Descrição Técnica / Regras de Negócio |
|---|---|---|---|
| `POST` | `/api/v1/users/register` | Público | Criação de perfil (`passenger` ou `driver`). Bloqueia `admin` (`422`). Senhas com Argon2id. |
| `POST` | `/api/v1/auth/login` | Público (Rate Limited) | Autenticação de credenciais. Retorna `access_token` (RS256) e `refresh_token`. |
| `POST` | `/api/v1/auth/refresh` | Público | Rotaciona `refresh_token` válido, invalida o anterior e emite novo JWT. |
| `POST` | `/api/v1/auth/logout` | JWT (`jwt.auth`) | Revoga `jti` na blacklist em tempo real e invalida refresh tokens ativos. |
| `GET` | `/api/v1/auth/certs` | Público (JWKS) | Exposição das chaves públicas RSA (`kty`, `alg`, `kid`, `n`, `e`). |
| `GET` | `/api/v1/auth/verify` | **Interno (`403` no Gateway)** | Validação síncrona de token + Blacklist para serviços na `internal-net`. |
| `GET` | `/api/v1/me` | JWT (`jwt.auth`) | Recupera dados do perfil autenticado (`PATCH /`, `PUT /password`, `GET /sessions`, `DELETE /account`). |
| `POST` | `/api/v1/drivers/{id}/approve` | JWT + **`ADMIN`** | Aprovação de motorista com trava otimista concorrente (`409 Conflict`). |

### 5.2. Contexto: Roteamento, Precificação e Corridas (`trip-matching`)

| Método | Endpoint | Acesso / RBAC | Descrição Técnica / Regras de Negócio |
|---|---|---|---|
| `POST` | `/api/v1/match/request` | `PASSENGER` | Cria corrida (`SEARCHING`) com validação de coordenadas e preço estimado. |
| `GET` | `/api/v1/match/status/{trip_id}` | Dono ou `ADMIN` | Consulta detalhes e status da corrida (protegido contra IDOR -> `403`). |
| `DELETE` | `/api/v1/match/cancel/{trip_id}` | `PASSENGER` (dono) | Cancela corrida em `SEARCHING` ou `MATCHED`. |
| `GET` | `/api/v1/match/available-trips` | `DRIVER` | Lista corridas em estado `SEARCHING`. |
| `POST` | `/api/v1/match/accept` | `DRIVER` | Motorista aceita corrida com trava atômica condicional (`409` se já aceita). |
| `PATCH` | `/api/v1/match/trip/{id}/arrive` | `DRIVER` (dono) | Sinaliza chegada ao ponto de embarque (`MATCHED → ARRIVED`). |
| `PATCH` | `/api/v1/match/trip/{id}/start` | `DRIVER` (dono) | Inicia corrida (`ARRIVED → IN_PROGRESS`; rejeita fora de estado com `400`). |
| `PATCH` | `/api/v1/match/trip/{id}/complete` | `DRIVER` (dono) | Encerra viagem (`IN_PROGRESS → COMPLETED`) e aciona `POST /payments/capture`. |
| `POST` | `/api/v1/pricing/calculate` | Autenticado | Calcula tarifa estimada com fator de Surge. |
| `GET` | `/api/v1/pricing/zones` | Público | Lista zonas ativas de precificação. |
| `POST` | `/api/v1/routes/optimize` | Autenticado | Calcula rota otimizada, distância e duração estimada. |

### 5.3. Contexto: Rastreamento em Tempo Real e Telemetria (`tracking-telemetry`)

| Método | Endpoint | Acesso / RBAC | Descrição Técnica / Regras de Negócio |
|---|---|---|---|
| `WS` | `/api/v1/tracking/stream/driver?token=...` | `driver` | Canal bidirecional para streaming de coordenadas GPS do motorista. |
| `WS` | `/api/v1/tracking/stream/passenger?token=...&trip_id=...` | `passenger` (dono) | Canal de consumo via Redis Pub/Sub para acompanhamento do veículo. |
| `POST` | `/api/v1/tracking/update-position` | `driver` | Endpoint REST de fallback para envio de posição (valida salto GPS e RN-001). |
| `GET` | `/api/v1/tracking/drivers/nearby` | `passenger`, `admin` | Consulta geoespacial (`GEORADIUS`) retornando motoristas online no raio. |
| `GET` | `/api/v1/tracking/trip/{trip_id}/current` | Dono ou `admin` | Última coordenada armazenada para a viagem. |
| `POST` | `/api/v1/tracking/events` | `driver` (dono) | Registro de eventos `HARD_BRAKE` / `RAPID_ACCEL`. |
| `GET` | `/api/v1/tracking/history/{trip_id}` | Dono ou `admin` | Histórico de breadcrumbs gravado em `velo_tracking`. |

### 5.4. Contexto: Processamento de Pagamentos e Finanças (`payment-finance`)

| Método | Endpoint | Acesso / RBAC | Descrição Técnica / Regras de Negócio |
|---|---|---|---|
| `GET` / `POST` / `DELETE` | `/api/v1/payments/methods` | `PASSENGER`, `ADMIN` | Gestão de cartões tokenizados vinculados ao usuário. |
| `POST` | `/api/v1/payments/authorize` | `PASSENGER`, `ADMIN` | Pré-autorização do valor estimado da corrida (`AUTHORIZED`). |
| `POST` | `/api/v1/payments/capture` | `DRIVER`, `PASSENGER`, `ADMIN` | Liquidação idempotente (`X-Idempotency-Key`) com crédito automático na carteira. |
| `POST` | `/api/v1/payments/refund` | Dono ou `ADMIN` | Estorno de transação capturada (protegido contra IDOR). |
| `GET` | `/api/v1/payments/receipt/{tripId}` | Dono ou `ADMIN` | Recibo da corrida (protegido contra IDOR -> `403`). |
| `GET` | `/api/v1/payments/balance` | `DRIVER` | Saldo disponível acumulado na carteira do motorista. |
| `POST` | `/api/v1/payments/withdraw` | `DRIVER` | Solicitação de saque protegida por lock pessimista (`204 No Content`). |

### 5.5. Contexto: Avaliações e Moderação (`review-rating`)

| Método | Endpoint | Acesso / RBAC | Descrição Técnica / Regras de Negócio |
|---|---|---|---|
| `POST` | `/api/v1/reviews` | `PASSENGER`, `DRIVER` | Cria avaliação de 1 a 5 estrelas (bloqueia autoavaliação com `400`). |
| `GET` | `/api/v1/reviews/{id}` | Autenticado | Consulta avaliação por UUID. |
| `GET` | `/api/v1/reviews/drivers/{id}/rating` | Autenticado | Retorna média e total de avaliações do motorista (cacheado). |
| `GET` | `/api/v1/reviews/stats/drivers/{id}` | Autenticado | Distribuição de notas por estrela (1 a 5). |
| `POST` | `/api/v1/reviews/{id}/report` | `PASSENGER`, `DRIVER` (avaliado) | Denuncia avaliação recebida (bloqueio IDOR -> `403`). |
| `PATCH` | `/api/v1/reviews/reports/{id}/resolve` | **`ADMIN`** | Modera e resolve denúncia (`RESOLVED` + ocultação da review). |

---

## 6. Verificação, Testes Automatizados e Execução

Todos os módulos foram validados com suites automatizadas e execução integrada em Docker (`docker compose up -d --build`):

| Repositório | Ferramenta | Resultado Verificado |
|---|---|---|
| `Velo-infra` (`e2e-tests`) | Jest E2E contra Gateway real | **5/5 suites · 18/18 testes aprovados** |
| `Velo-identity-driver-service` | PHPUnit (Feature & Unit) | **4/4 suites · 8/8 testes (31 asserções) aprovados** |
| `Velo-trip-matching-service` | Jest (Unit) | **9/9 suites · 12/12 testes aprovados** |
| `Velo-tracking-telemetry-service` | `tsc --noEmit` + Vitest | **2/2 suites · 8/8 testes aprovados** |
| `Velo-payment-finance-service` | Maven JUnit 5 + Mockito | **2/2 suites · 5/5 testes aprovados (`BUILD SUCCESS`)** |
| `Velo-review-rating-service` | Jest (Unit) | **2/2 suites · 4/4 testes aprovados** |
| `Velo-mobile-app` | `tsc --noEmit` (TypeScript) | **0 erros** |

### Execução Rápida
```bash
cd Velo-infra
docker compose up -d --build
docker compose ps   # 12/12 containers healthy; apenas velo-nginx expõe porta 80
```
