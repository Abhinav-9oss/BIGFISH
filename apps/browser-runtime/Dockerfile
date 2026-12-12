FROM mcr.microsoft.com/playwright:v1.56.1-noble
WORKDIR /app
COPY apps/browser-runtime/package.json ./package.json
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npm install --omit=dev
COPY apps/browser-runtime/server.mjs ./server.mjs
ENV NODE_ENV=production
ENV PORT=8790
EXPOSE 8790
USER pwuser
CMD ["node", "server.mjs"]
