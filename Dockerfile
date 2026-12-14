FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
RUN npm ci

COPY src/ ./src/
RUN npm run build

FROM node:22-alpine AS runtime

WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node datasets/ ./datasets/
COPY --chown=node:node baseline/ ./baseline/
COPY --chown=node:node judge/ ./judge/
COPY --chown=node:node prompts/ ./prompts/

USER node
EXPOSE 9464

CMD ["node", "dist/cli.js", "serve", "--port", "9464", "--interval-s", "30", "--dataset", "/app/datasets/golden.jsonl", "--baseline", "/app/baseline/baseline.json", "--contract", "/app/judge/contract.json"]
