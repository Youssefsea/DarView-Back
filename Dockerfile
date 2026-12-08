# ---- Build stage ----
FROM node:20-alpine AS build
WORKDIR /app
COPY package*.json ./
COPY prisma ./prisma
RUN npm ci --no-audit --no-fund
RUN npx prisma generate
COPY tsconfig.json ./
COPY src ./src
COPY openapi.yaml ./
RUN npm run build

# ---- Runtime stage ----
FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
COPY prisma ./prisma
RUN npm ci --omit=dev --no-audit --no-fund && npx prisma generate && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY openapi.yaml ./
RUN mkdir -p uploads
EXPOSE 4000
# Apply migrations, then start. For a one-command demo, docker-compose handles the DB.
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/index.js"]
