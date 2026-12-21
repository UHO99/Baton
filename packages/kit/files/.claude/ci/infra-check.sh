#!/bin/sh
# Control Plane 키트: 인프라 파일 검사. CI 가 부른다 (내 PC 에서도 sh 로 돌릴 수 있다).
#   --compose 파일   docker compose 문법·구조 (docker compose config). env_file 이 저장소에 없어도 된다
#   --chart 폴더     Helm 차트: 의존 차트 받기 → helm lint → helm template 결과를 kubeconform 으로
#   --kustomize 폴더 kustomize build 결과를 kubeconform 으로
#   --manifests 폴더 그 폴더의 Kubernetes YAML 을 kubeconform 으로
# kubeconform 은 -strict(모르는 칸·겹친 키도 오류), CRD 처럼 스키마가 없는 종류는 건너뛴다.
# 없는 도구(kubeconform·helm·kustomize)는 ~/.cp-bin 에 받는다. 하나가 실패해도 끝까지 보고 마지막에 실패로 끝난다.
set -u
HELM_VERSION=v3.16.4
KUSTOMIZE_VERSION=v5.5.0
BIN="${HOME:-/tmp}/.cp-bin"
mkdir -p "$BIN"
PATH="$BIN:$PATH"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail=0

has() { command -v "$1" >/dev/null 2>&1; }
need_curl() {
  has curl && return 0
  has apk && apk add --no-cache curl >/dev/null && return 0
  echo "curl 이 없어 도구를 받을 수 없습니다" >&2
  return 1
}
get_kubeconform() {
  has kubeconform && return 0
  need_curl && curl -fsSL https://github.com/yannh/kubeconform/releases/latest/download/kubeconform-linux-amd64.tar.gz | tar xz -C "$BIN" kubeconform
}
get_helm() {
  has helm && return 0
  need_curl && curl -fsSL "https://get.helm.sh/helm-$HELM_VERSION-linux-amd64.tar.gz" | tar xz -C "$TMP" linux-amd64/helm && mv "$TMP/linux-amd64/helm" "$BIN/helm"
}
get_kustomize() {
  has kustomize && return 0
  need_curl && curl -fsSL "https://github.com/kubernetes-sigs/kustomize/releases/download/kustomize%2F$KUSTOMIZE_VERSION/kustomize_${KUSTOMIZE_VERSION}_linux_amd64.tar.gz" | tar xz -C "$BIN" kustomize
}
kc() { kubeconform -strict -ignore-missing-schemas -summary "$@"; }
bad() {
  echo "실패: $1" >&2
  fail=1
}

check_chart() {
  dir=$1
  get_helm && get_kubeconform || { bad "도구를 받지 못했습니다 ($dir)"; return; }
  if grep -q '^dependencies:' "$dir/Chart.yaml"; then
    # http(s) 저장소는 이름을 붙여 둬야 받는다 (oci:// 와 file:// 은 그대로)
    n=0
    for r in $(sed -n "s/^[[:space:]-]*repository:[[:space:]]*[\"']\{0,1\}\(https\{0,1\}:\/\/[^\"' ]*\).*/\1/p" "$dir/Chart.yaml" | sort -u); do
      n=$((n + 1))
      helm repo add "cp-$n" "$r" >/dev/null || bad "차트 저장소를 더하지 못했습니다: $r"
    done
    helm dependency build "$dir" >/dev/null || { bad "의존 차트를 받지 못했습니다 ($dir)"; return; }
  fi
  helm lint "$dir" || bad "helm lint ($dir)"
  if helm template cp "$dir" >"$TMP/chart.yaml"; then
    kc "$TMP/chart.yaml" || bad "kubeconform ($dir 의 helm template 결과)"
  else
    bad "helm template ($dir)"
  fi
}

while [ $# -gt 1 ]; do
  kind=$1
  target=$2
  shift 2
  echo "== $kind $target"
  case $kind in
    --compose)
      docker compose -f "$target" config --quiet --no-env-resolution || bad "docker compose config ($target)"
      ;;
    --chart)
      check_chart "$target"
      ;;
    --kustomize)
      if get_kustomize && get_kubeconform; then
        if kustomize build "$target" >"$TMP/kustomize.yaml"; then
          kc "$TMP/kustomize.yaml" || bad "kubeconform ($target 의 kustomize build 결과)"
        else
          bad "kustomize build ($target)"
        fi
      else
        bad "도구를 받지 못했습니다 ($target)"
      fi
      ;;
    --manifests)
      if get_kubeconform; then kc "$target" || bad "kubeconform ($target)"; else bad "도구를 받지 못했습니다 ($target)"; fi
      ;;
    *)
      bad "모르는 검사: $kind"
      ;;
  esac
done
exit $fail
