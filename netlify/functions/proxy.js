'use strict';

const { wrapVercelHandler } = require('../lib/adapter');
const apiHandler = require('../../api/proxy');

exports.handler = wrapVercelHandler(apiHandler);
