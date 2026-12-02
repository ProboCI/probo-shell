#
# Copyright 2022 ProboCI, LLC

# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at

# http://www.apache.org/licenses/LICENSE-2.0

# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
#

# No native modules or Docker CLI are needed: sessions use the Docker Engine
# API over the mounted socket, so this builds for any architecture as-is.
FROM node:24-alpine

ENV NODE_ENV=production
WORKDIR /home/probo/app

# Install dependencies first so code changes don't invalidate this layer.
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

COPY . .

# Runs as root: the mounted Docker socket is root-equivalent either way, and
# its group ID differs between hosts.
EXPOSE 3015

CMD ["sh", "/home/probo/app/bin/startup.sh"]
