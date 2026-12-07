module.exports = {
  apps: [{
    name: 'spoxhub-booking',
    cwd: '/opt/spoxhub/bookingTool',
    script: 'server.js',
    exec_mode: 'fork',
    env: {
      NODE_ENV: 'production',
      NODE_EXTRA_CA_CERTS: '/opt/spoxhub/bookingTool/certs/starfield-g2-intermediate.pem'
    }
  }]
};
