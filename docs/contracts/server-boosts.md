# Boosts de servidor: cobro en puntos

Servers es dueño de los boosts (contador, nivel y beneficios, ver
`discordia-servers/docs/contracts/servers-api.md`). Billing solo descuenta el
precio del saldo del miembro. Retirar un boost **no reembolsa**: no hay operación
inversa ni crédito asociado.

## `GET /billing/me/boost-quote` (público, vía Gateway)

Precio de un boost y cuánto le falta al actor. Solo lectura.

```json
{ "data": { "pricePoints": "100", "balance": "40", "missingPoints": "60" } }
```

## `POST /internal/boosts/charges` (solo servers)

Gateway no publica `/internal/*`. Si `INTERNAL_SERVICE_TOKEN` está configurado se
exige `x-internal-token` (401 si falta o no coincide).

Body: `{ "userId": "<uuid>", "boostId": "<uuid>" }` (sin otros campos; 400 si no).

- **201** `{ data: { boostId, pricePoints, balanceAfter, replayed: false } }`:
  débito `BOOST_PURCHASE` con origen `server.boost` / `boostId`.
- **200** igual, con `replayed: true`: el boost ya estaba cobrado. Conserva el precio
  y el saldo posterior originales; no descuenta de nuevo. Servers reintenta así los
  cobros inciertos.
- **409** `{ code: "BOOST_INSUFFICIENT_POINTS", pricePoints, balance, missingPoints }`:
  saldo insuficiente; no se escribe nada.
- **409** Problem Details `BOOST_CHARGE_CONFLICT`: el mismo boost ya se cobró con
  otro usuario o precio.
- **503** `BOOSTS_UNAVAILABLE`: sin base de datos configurada.

Los importes son strings decimales (bigint), como el resto de la API de puntos.

## Configuración

`BOOST_PRICE_POINTS` (entero de 1 a 1000000, por defecto 100). Cambiarlo afecta
solo a boosts nuevos: un replay conserva el precio con el que se cobró.
