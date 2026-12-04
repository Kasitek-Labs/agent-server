FROM rust:1.91-bookworm AS build
WORKDIR /src
COPY kasitek-execution-engine/Cargo.toml kasitek-execution-engine/Cargo.lock ./
COPY kasitek-execution-engine/crates ./crates
RUN cargo build --release -p engine-server

FROM debian:bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/kasitek-engine-server /usr/local/bin/kasitek-engine-server
ENV ENGINE_ADDR=0.0.0.0:8080
EXPOSE 8080
CMD ["kasitek-engine-server"]
