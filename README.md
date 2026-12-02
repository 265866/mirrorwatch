# mirrorwatch

[![CI](https://github.com/265866/mirrorwatch/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/265866/mirrorwatch/actions/workflows/ci.yml?query=branch%3Amain)
[![Latest release](https://img.shields.io/github/v/release/265866/mirrorwatch)](https://github.com/265866/mirrorwatch/releases/latest)

Keeps local copies of watched GitHub repositories and Hugging Face models, and alerts on Discord
when one is taken down.

> **To write:** the opening, in a paragraph or two that start from the sentence above. A stranger
> reads it to decide whether this is for them, so say, with every claim checked against the code
> and every value, such as an interval, a port or a path, copied from it rather than from memory:
>
> - if it's mainly one owner's configuration that a program acts on, say so, since its honest Quick
>   start is then how a change is made here;
> - who it's for, and what it does for them, in their words rather than the code's;
> - how it differs from what they'd use instead, named, or by kind when you can't vouch for the
>   comparison;
> - its limits: what it doesn't do, and what it never sends, stores or logs;
> - if it spends money, such as on paid API calls, say what on, and whether the Quick start can
>   spend it by accident;
> - what it contacts, and what it does, with no key, credentials or login.

> **To write:** the features, as a list: a bullet for each thing a person can do with it, most
> important first. One suggestion, not a rule: a bold lead, a sentence, and a link to the page or
> section that says more. Write the list this project needs.

> **To write:** the sample: what it produces, such as a request and its response, a message it
> sends or a file it writes, in a fenced code block, from a real run on invented data.

## Quick start

> **To write:** the shortest path from nothing to something the reader can see work, as numbered
> steps with commands to copy, starting with what the reader needs, every tool the commands call
> included, such as curl or jq. Say how to remove it, after the last step or in its own section.
> Depth, such as every option or platform, goes on a page under `docs/`, with an entry under
> Documentation. When what the reader needs, or where its files live and how to remove it, runs past
> a few lines, give it a section of its own between Quick start and Documentation, such as
> `## Requirements`, and add it to `readme_sections` in `Cargo.toml`.
> For this service, cover:
>
> - how it's reached, and how a reader consumes what it produces: its port, its authentication
>   and the credentials each install path has, and any proxy in front;
> - the configuration that matters: the environment variables, where its data persists, and how
>   much that grows per day;
> - the long-running install, such as a deploy kit or a systemd unit, if it isn't the Quick start,
>   and what that host needs, such as memory and disk;
> - the outside services it calls: their keys and quotas, and the load it puts on them;
> - what a restart or a reboot does, what it misses while it's down, and how it relates to other
>   copies of it, such as a secondary;
> - how a new user gets a database or other state the program won't create itself, with any
>   container image named in full, such as `docker.io/library/postgres`, which stock Podman needs;
> - the last step: a health check, or a request and its response.
>
> Show the command that runs the image, and link [Container image](docs/install.md) for its tags
> and digest and [Verify a release](docs/verifying-releases.md) for checking it.

## Documentation

- [Container image](docs/install.md): the image's tags and digest, and a reference `docker run`.
- [Verify a release](docs/verifying-releases.md): check that a download came from this repository.
- [Design](docs/design.md): the goals, the architecture, and the decisions behind them.
- [Stability](docs/stability.md): what a release can change, and what to read before you upgrade.
- [Contributing](CONTRIBUTING.md): set up, run the checks, and send a change.
- [Security policy](SECURITY.md): how to report a vulnerability.
- [Changelog](CHANGELOG.md): what changed in each release.

## License

Released under either the [MIT License](LICENSE-MIT) or the [Apache License 2.0](LICENSE-APACHE), at
your option.

The image holds the licenses of the crates it is built with in
`/usr/share/doc/mirrorwatch/THIRD-PARTY-LICENSES.html`.
