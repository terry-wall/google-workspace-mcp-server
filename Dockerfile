FROM node:20-slim

# Set noninteractive frontend for apt-get
ENV DEBIAN_FRONTEND=noninteractive

# Install dependencies needed for Google Workspace CLI
RUN apt-get update && apt-get install -y \
    python3 \
    python3-pip \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install Google Workspace CLI globally
RUN npm install -g @googleworkspace/cli

# Copy package files
COPY package.json ./

# Install dependencies
RUN npm install

# Copy source files and build configuration
COPY tsconfig.json ./
COPY src/ ./src/

# Build the TypeScript code
RUN npm run build

# Remove dev dependencies to reduce image size
RUN npm prune --production

# Create non-root user for security
RUN useradd -m -u 1001 appuser && chown -R appuser:appuser /app
USER appuser

# Expose the port
EXPOSE 3000

# Health check using node fetch (slim images don't have curl)
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://localhost:3000/mcp').then(r=>{process.exit(r.ok?0:1)}).catch(()=>process.exit(1))"

# Start the server
CMD ["node", "dist/index.js"]
