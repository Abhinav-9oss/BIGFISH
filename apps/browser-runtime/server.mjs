FROM mcr.microsoft.com/playwright:v1.56.1-noble
WORKDIR /app
COPY package.json ./package.json
RUN npm install --omit=dev --ignore-scripts
COPY server.mjs ./server.mjs
ENV NODE_ENV=production
EXPOSE 8790
USER pwuser
CMD ["node", "server.mjs"]
