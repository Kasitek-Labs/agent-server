FROM rust:1.91-bookworm AS build
WORKDIR /src
COPY execution/Cargo.toml execution/Cargo.lock ./
COPY execution/crates ./crates
RUN cargo build --release -p kasitek-execution-server

FROM debian:bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/kasitek-execution-server /usr/local/bin/kasitek-execution-server
ENV ENGINE_ADDR=0.0.0.0:8080
EXPOSE 8080
CMD ["kasitek-execution-server"]
