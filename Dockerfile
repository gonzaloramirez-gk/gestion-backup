# Entorno de TESTING (Dokploy/VPS): app Next + DB SQLite LOCAL en /app/data.
# Mínimo absoluto — sin Turso, sin sync worker, sin crons.
# node:24-slim (glibc) a propósito: @libsql/client usa bindings nativos y en
# alpine/musl puede fallar la carga del binario.
FROM node:24-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

RUN npm run build

EXPOSE 3000
CMD ["npm", "start"]