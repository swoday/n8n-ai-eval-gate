SHELL := /bin/bash
PATH := $(HOME)/.local/bin:$(PATH)

WEEK1_VALUES := ../n8n-queue-mode-k3s/monitoring/kube-prometheus-stack-values.yaml
KP_CHART := oci://ghcr.io/prometheus-community/charts/kube-prometheus-stack
KP_VERSION := 94.2.2
CLUSTER_NAME := n8n-qm
IMAGE := n8n-ai-eval-gate:dev

.PHONY: help build-image obs-up obs-test obs-down lint-deploy

help:
	@echo "Targets:"
	@echo "  make build-image  - Build $(IMAGE) and import into k3d cluster $(CLUSTER_NAME)"
	@echo "  make obs-up       - Deploy Grafana AI Quality dashboard, kube-prometheus-stack overlay, and eval-gate K8s manifests"
	@echo "  make obs-test     - Run observability tests (tests/obs/o01..o04)"
	@echo "  make obs-down     - Remove eval-gate K8s manifests and AI Quality Grafana dashboard ConfigMap"
	@echo "  make lint-deploy  - Run offline yamllint, kubeconform, jq, shellcheck, and helm template checks"

build-image:
	docker build -t $(IMAGE) .
	k3d image import $(IMAGE) -c $(CLUSTER_NAME)

obs-up:
	kubectl create namespace monitoring --dry-run=client -o yaml | kubectl apply -f -
	kubectl create configmap ai-quality-grafana-dashboard \
		--namespace monitoring \
		--from-file=ai-quality.json=deploy/grafana/ai-quality.json \
		--dry-run=client -o yaml | kubectl apply -f -
	helm upgrade --install kube-prometheus-stack $(KP_CHART) \
		--version $(KP_VERSION) \
		--namespace monitoring --create-namespace \
		-f $(WEEK1_VALUES) \
		-f deploy/values-ai-quality.yaml \
		--wait --timeout 5m
	kubectl apply -k deploy/k8s
	kubectl -n eval-gate rollout status deployment/jaeger --timeout=180s
	kubectl -n eval-gate rollout status deployment/otel-collector --timeout=180s
	kubectl -n eval-gate rollout status deployment/eval-gate --timeout=180s
	kubectl -n monitoring rollout status deployment/kube-prometheus-stack-grafana --timeout=180s

obs-test:
	./tests/obs/o01-prometheus-target.sh
	./tests/obs/o02-eval-metrics.sh
	./tests/obs/o03-grafana-dashboard.sh
	./tests/obs/o04-otel-jaeger.sh

obs-down:
	kubectl delete -k deploy/k8s --ignore-not-found
	kubectl delete configmap ai-quality-grafana-dashboard -n monitoring --ignore-not-found

lint-deploy:
	@echo "=== [1/5] yamllint ==="
	yamllint -c .yamllint deploy ci-example
	@echo "=== [2/5] kubeconform (deploy/k8s/) ==="
	@set -euo pipefail; \
	out="$$(kubeconform -strict -summary -skip ServiceMonitor,PrometheusRule,Kustomization deploy/k8s/)"; \
	printf '%s\n' "$$out"; \
	re='Valid: ([0-9]+), Invalid: ([0-9]+), Errors: ([0-9]+), Skipped: ([0-9]+)'; \
	[[ "$$out" =~ $$re ]]; \
	valid="$${BASH_REMATCH[1]}"; invalid="$${BASH_REMATCH[2]}"; errors="$${BASH_REMATCH[3]}"; skipped="$${BASH_REMATCH[4]}"; \
	echo "Parsed summary: valid=$$valid invalid=$$invalid errors=$$errors skipped=$$skipped"; \
	(( valid > 0 && invalid == 0 && errors == 0 ))
	@echo "=== [3/5] Grafana dashboard JSON check ==="
	jq empty deploy/grafana/ai-quality.json && echo "PASS: deploy/grafana/ai-quality.json is valid JSON"
	@echo "=== [4/5] shellcheck ==="
	shellcheck scripts/*.sh scripts/drills/*.sh tests/obs/*.sh
	@echo "=== [5/5] helm template check (kube-prometheus-stack + values-ai-quality.yaml) ==="
	@set -euo pipefail; \
	rendered="$$(helm template kp-stack $(KP_CHART) --version $(KP_VERSION) --namespace monitoring -f $(WEEK1_VALUES) -f deploy/values-ai-quality.yaml)"; \
	grep -q 'n8n-grafana-dashboard' <<<"$$rendered"; \
	grep -q 'ai-quality-grafana-dashboard' <<<"$$rendered"; \
	echo "PASS: helm template includes both n8n-grafana-dashboard and ai-quality-grafana-dashboard"
