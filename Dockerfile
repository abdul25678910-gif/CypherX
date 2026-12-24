FROM node:24

# Install dependencies
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg imagemagick webp && apt-get clean

# Set working directory
WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm install && npm cache clean --force

# Copy application code
COPY . .

# Gemini chatbot: kept outside /app, which the bot downloader overwrites
RUN mkdir -p /opt/cx-gemini \
  && cp gemini/hook.js /opt/cx-gemini/hook.js \
  && cp src/gemini-chatbot.js /opt/cx-gemini/chatbot.js
ENV NODE_PATH=/app/node_modules
ENV NODE_OPTIONS="--require /opt/cx-gemini/hook.js"

# Expose port
EXPOSE 3000

# Set environment
ENV NODE_ENV production

# Run command
CMD ["npm", "run", "start"]