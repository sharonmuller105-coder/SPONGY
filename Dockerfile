
FROM node:22-alpine

WORKDIR /app

COPY . .

RUN echo "===== SPONGY BUILD FILE CHECK =====" && ls -la /app && test -f /app/whatsapp.js

RUN npm install --omit=dev

EXPOSE 8080

ENV PORT=8080

CMD ["npm", "start"]
