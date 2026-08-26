# Entorno de TESTING (Dokploy/VPS): app en MODO DEV + DB SQLite LOCAL en /app/data.
# Mínimo absoluto — sin Turso, sin sync worker, sin crons, sin prod-seed.
#
# Modo dev a propósito:
#  - Habilita el bypass /dev/simulate y /api/auth/dev/login (404 en producción).
#  - Las cookies de sesión no usan Secure → login por HTTP directo (IP:3000).
#  - El seed de producción NO corre → la DB copiada queda EXACTAMENTE tal cual
#    (usuarios y passwords intactos); el PM de dev admin/admin se crea solo.
FROM node:24-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

ENV NODE_ENV=development

EXPOSE 3000
CMD ["npm", "run", "dev"]