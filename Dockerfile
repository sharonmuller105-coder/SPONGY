
FROM node:22-alpine

WORKDIR /app

COPY package.json ./

RUN npm install --omit=dev

COPY WhatsApp.js ./

EXPOSE 8080

ENV PORT=8080

CMD ["npm", "start"]
