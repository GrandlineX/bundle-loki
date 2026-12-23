# Changelog
All notable changes to this project will be documented in this file.

## [Unreleased]
### Changed
- The npm package no longer contains `CHANGELOG.md`, it is in the repository

## [4.0.0-alpha.1] - Unreleased
### Added
- `LokiLogger`: sends the log of the kernel to Grafana Loki, with labels for app, level and
  channel. Lines wait if the server does not answer
