FROM mcr.microsoft.com/playwright:v1.56.1-noble
WORKDIR /app
COPY package.json ./package.json
RUN npm install --omit=dev --ignore-scripts
COPY server.mjs ./server.mjs
COPY browser-provider.mjs ./browser-provider.mjs
COPY browser-lifecycle.mjs ./browser-lifecycle.mjs
COPY cloudflare-browser-run.mjs ./cloudflare-browser-run.mjs
COPY provider-smoke.mjs ./provider-smoke.mjs
ENV NODE_ENV=production
EXPOSE 8790
USER pwuser
CMD ["node", "server.mjs"]
