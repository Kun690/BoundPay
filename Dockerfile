FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev && npm cache clean --force
COPY src/ src/
COPY contracts/compiled.json contracts/compiled.json
COPY evidence/source-transfer.json evidence/source-transfer.json
ENV CASE_LISTEN_HOST=0.0.0.0 CASE_LISTEN_PORT=4702 CASE_MERCHANT_KEY_FILE=/run/secrets/merchant.json
RUN mkdir -p /var/lib/boundpay && chown node:node /var/lib/boundpay
USER node
CMD ["node", "src/chain/cli.mjs", "serve"]
