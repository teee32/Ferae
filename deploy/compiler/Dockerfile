# syntax=docker/dockerfile:1.7
FROM node:24-bookworm-slim
WORKDIR /opt/compiler
# Dependencies are installed at build time. The runtime has no public network.
RUN --mount=type=secret,id=proxy_ca,mode=0444 \
    if [ -f /run/secrets/proxy_ca ]; then \
      printf 'Acquire::https::CaInfo "/run/secrets/proxy_ca";\n' > /etc/apt/apt.conf.d/99-ferae-build-ca; \
      sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources; \
    fi; \
    apt-get update \
    && apt-get install -y --no-install-recommends texlive-xetex texlive-latex-extra texlive-lang-chinese texlive-fonts-recommended fonts-noto-cjk \
    && dpkg-query -W > /opt/compiler/package-versions.txt \
    && rm -rf /var/lib/apt/lists/* /etc/apt/apt.conf.d/99-ferae-build-ca
RUN --mount=type=bind,source=.,target=/compiler-source \
    install -m 0644 /compiler-source/warmup.tex /compiler-source/service.mjs . \
    && xelatex -no-shell-escape -halt-on-error -interaction=nonstopmode -synctex=1 warmup.tex \
    && xelatex -no-shell-escape -halt-on-error -interaction=nonstopmode -synctex=1 warmup.tex \
    && rm -f warmup.pdf warmup.synctex.gz warmup.aux warmup.log warmup.out
USER node
EXPOSE 8081
CMD ["node", "/opt/compiler/service.mjs"]
