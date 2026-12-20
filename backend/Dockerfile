FROM node:22-alpine

# Prisma's query/schema engine on Alpine needs OpenSSL & CA certs for TLS (e.g. Neon)
RUN apk add --no-cache openssl ca-certificates

WORKDIR /app

COPY package*.json ./
RUN npm ci --no-audit --no-fund --fetch-retries=5 --fetch-retry-mintimeout=20000 --fetch-retry-maxtimeout=120000

COPY prisma ./prisma
RUN npx prisma generate

COPY . .

EXPOSE 4000

CMD ["sh", "-c", "npx prisma migrate deploy && npx tsx prisma/seed.ts && npm run dev"]
