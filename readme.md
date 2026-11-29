# [collect-public-packages](https://github.com/marketplace/actions/collect-public-packages)

[![ci](https://github.com/AlexAegis/collect-public-packages/actions/workflows/cicd.yml/badge.svg)](https://github.com/AlexAegis/collect-public-packages/actions/workflows/cicd.yml)
[![codacy](https://app.codacy.com/project/badge/Grade/4cc2c35d0cab43c7a37256a9d063c64f)](https://app.codacy.com/gh/AlexAegis/collect-public-packages/dashboard?utm_source=gh&utm_medium=referral&utm_content=&utm_campaign=Badge_grade)
[![codecov](https://codecov.io/gh/AlexAegis/collect-public-packages/branch/master/graph/badge.svg?token=kw8ZeoPbUh)](https://codecov.io/gh/AlexAegis/collect-public-packages)

This action scans your workspace (based on `pnpm-workspace.yaml` and the
`workspaces` property in your `package.json` file) for packages and outputs the
name of every package where the property `private` is explicitly set to `false`.
It will then check if the package at that version exists on the `registry`, and
partitions the result based on that.

![banner](./docs/banner.png)

## Inputs

- `registry`: optional `http://` or `https://` npm registry URL to check
  published versions against. Default: empty (uses npm's configured registry).

## Outputs

Every output is a JSON-encoded array (parse with `fromJSON(...)`) and remains
unset when empty.

- `public_packages`: checked public package objects
- `already_published_packages`: checked public package objects already published
- `non_published_packages`: checked public package objects not yet published
- `public_package_names`: names of all public packages
- `already_published_package_names`: names of already published public packages
- `non_published_package_names`: names of not yet published public packages

## Use

Construct a job matrix strategy to release every public package in a repository.

A job matrix would fail to construct if its array is empty. For this reason this
action only outputs non-empty arrays. If there are no public packages within the
repository it outputs nothing. This makes it trivial to use the same output as a
condition for the job.

> When there are no public packages, the job won't run because of the condition

![case-no-public](./docs/case-no-public.png)

### Example workflow

> For a real-world usecase check the workflows of this repository!

```yaml
name: simple-test

on:
  workflow_dispatch:
  push:
    branches: '**'

jobs:
  collect:
    runs-on: ubuntu-latest
    outputs:
      public_packages: ${{ steps.collect_packages.outputs.public_packages }}
      already_published_packages:
        ${{ steps.collect_packages.outputs.already_published_packages }}
      non_published_packages:
        ${{ steps.collect_packages.outputs.non_published_packages }}
      public_package_names:
        ${{ steps.collect_packages.outputs.public_package_names }}
      already_published_package_names:
        ${{ steps.collect_packages.outputs.already_published_package_names }}
      non_published_package_names:
        ${{ steps.collect_packages.outputs.non_published_package_names }}
    steps:
      - name: checkout
        uses: actions/checkout@v6
        with:
          fetch-depth: 1
      - name: collect packages
        id: collect_packages
        uses: AlexAegis/collect-public-packages@v2
        with:
          registry: https://registry.npmjs.org
  print:
    name: |
      print ${{ matrix.package.package_name }}@${{ matrix.package.package_version }}
    runs-on: ubuntu-latest
    if: needs.collect.outputs.public_packages
    strategy:
      matrix:
        package: ${{ fromJSON(needs.collect.outputs.public_packages) }}
    needs: [collect]
    steps:
      - name: print package data
        env:
          PACKAGE_NAME: ${{ matrix.package.package_name }}
          PACKAGE_VERSION: ${{ matrix.package.package_version }}
          PACKAGE_NAME_WITHOUT_ORG:
            ${{ matrix.package.package_name_without_org }}
          PACKAGE_NAME_ONLY_ORG: ${{ matrix.package.package_name_only_org }}
          PACKAGE_PATH_FROM_ROOT_PACKAGE:
            ${{ matrix.package.package_path_from_root_package }}
          IS_PUBLISHED: ${{ matrix.package.is_published }}
        run: |
          printf '%s\n' "package_name: $PACKAGE_NAME"
          printf '%s\n' "package_version: $PACKAGE_VERSION"
          printf '%s\n' "package_name_without_org: $PACKAGE_NAME_WITHOUT_ORG"
          printf '%s\n' "package_name_only_org: $PACKAGE_NAME_ONLY_ORG"
          printf '%s\n' "package_path_from_root_package: $PACKAGE_PATH_FROM_ROOT_PACKAGE"
          printf '%s\n' "is_published: $IS_PUBLISHED"
```
