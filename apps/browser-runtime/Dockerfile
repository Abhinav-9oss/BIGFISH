FROM mcr.microsoft.com/playwright:v1.56.1-noble
WORKDIR /app
COPY package.json ./package.json
RUN npm install --omit=dev --ignore-scripts
COPY server.mjs ./server.mjs
COPY browser-provider.mjs ./browser-provider.mjs
COPY provider-registry.mjs ./provider-registry.mjs
COPY egress-proxy.mjs ./egress-proxy.mjs
COPY request-policy.mjs ./request-policy.mjs
ENV NODE_ENV=production
EXPOSE 8790
USER pwuser
CMD ["node", "server.mjs"]
