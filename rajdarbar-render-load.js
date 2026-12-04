import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE_URL = 'https://rajdarbar-backend.onrender.com';

export const options = {
  stages: [
    { duration: '30s', target: 100 },
    { duration: '2m', target: 100 },
    { duration: '30s', target: 0 },
  ],
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<2000'],
  },
  gracefulStop: '30s',
};

const endpoints = [
  '/health',
  '/api/v1/public/config',
  '/api/v1/markets',
];

export default function () {
  const endpoint = endpoints[__ITER % endpoints.length];

  const response = http.get(`${BASE_URL}${endpoint}`, {
    tags: { endpoint },
    timeout: '30s',
  });

  check(response, {
    'status is 200': (r) => r.status === 200,
    'response received': (r) => r.body !== null,
  });

  sleep(30);
}
