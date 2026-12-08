# Backend-only image (API + uploaded photos). Use this when the backend is deployed from its own folder or repo.
# The admin panel is then hosted separately (for example on Netlify) and calls this API.
FROM node:24-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV NODE_ENV=production PORT=4000 DB_PATH=/data/dairy.db
RUN mkdir -p /data
EXPOSE 4000
# Seeds demo data the first time (when the database is empty), then starts the server.
CMD ["sh", "-c", "node --no-warnings src/seed.js; node --no-warnings src/server.js"]
