// webpack.config.js

var webpack = require("webpack");
var path = require("path");
var fs = require("fs");
var nodeExternals = require("webpack-node-externals");

process.traceDeprecation = true;

function config(nodeEnv) {
  return {
    devtool: "source-map",
    mode: nodeEnv,
    resolve: {
      extensions: [".webpack.js", ".web.js", ".js", ".ts", ".tsx"],
    },
    output: {
      path: __dirname + "/dist/",
      filename: "[name].bundle.js",
    },
    module: {
      rules: [
        // All files with a '.ts' or '.tsx' extension will be handled by 'ts-loader'.
        { test: /\.tsx?$/, loader: "ts-loader", exclude: /node_modules/ },

        // All output '.js' files will have any sourcemaps re-processed by 'source-map-loader'.
        {
          enforce: "pre",
          test: /\.js$/,
          loader: "source-map-loader",
          exclude: [/node_modules\/export-to-csv/, /fast-csv/, /saxes/, /xmlchars/],
        },
        {
          test: /\.less$/,
          use: ["style-loader", "css-loader", "less-loader"],
        },
        {
          test: /\.scss$/,
          use: [
            "style-loader",
            "css-loader",
            "resolve-url-loader",
            "sass-loader",
          ],
        },
        {
          test: /\.css$/,
          use: ["style-loader", "css-loader"],
        },
        {
          test: /\.(jpe?g|png|gif|svg)$/i,
          use: [
            {
              loader: "file-loader",
              options: {
                hash: "sha512",
                digest: "hex",
                name: "[hash].[ext]",
              },
            },
            {
              loader: "image-webpack-loader",
              options: {
                bypassOnDebug: true,
                optipng: {
                  optimizationLevel: 7,
                },
                gifsicle: {
                  interlaced: false,
                },
              },
            },
          ],
        },
        {
          test: /\.(eot|svg|ttf|woff|woff2)$/,
          use: {
            loader: "file-loader",
            options: {
              name: "public/fonts/[name].[ext]",
            },
          },
        },
      ],
    },
    optimization: {},
    plugins: [
      new webpack.IgnorePlugin({ resourceRegExp: /^\.\/stores\/appStore$/ }),
      new webpack.DefinePlugin({
        "process.env": {
          NODE_ENV: JSON.stringify(nodeEnv),
        },
      }),
    ],
  };
}

function development() {
  var dev = config("development");
  Object.assign(dev.optimization, {
    minimize: false,
  });
  return dev;
}

function production() {
  var prod = config("production");
  prod.optimization.minimize = true;
  return prod;
}

// MUC hardening: the renderer is sandboxed with contextIsolation and no
// Node.js integration, so it is built as a plain web bundle. Any attempt to
// pull Node built-ins into renderer code fails the build instead of failing
// (or silently gaining Node access) at runtime.
var render = {
  target: "web",
  entry: {
    tadapp: "./src/electronRenderMain.tsx",
    // MUC: Excel import wizard page
    excelImport: "./src/excelImportRenderMain.tsx",
  },
  resolve: {
    extensions: [".webpack.js", ".web.js", ".js", ".ts", ".tsx"],
    fallback: {
      fs: false,
      path: false,
      util: false,
      events: false,
    },
  },
};

var MAIN_BUNDLED = ["yazl", "buffer-crc32"];

var app = {
  target: "electron-main",
  entry: {
    main: "./app/main.ts",
  },
  externalsPresets: { node: true }, // in order to ignore built-in modules like path, fs, etc.
  // MUC: yazl (Excel export ZIP writer) is bundled into main.js, like the
  // worker bundles yauzl / saxes, so the packaged app needs nothing outside app.asar
  externals: [
    nodeExternals({ allowlist: MAIN_BUNDLED }),
    nodeExternals({ modulesDir: "../../node_modules", allowlist: MAIN_BUNDLED }),
  ],
  node: {
    __dirname: false,
    __filename: false,
  },
};

// MUC: Excel import worker thread. yauzl / saxes are bundled in (only Node
// built-ins stay external) so the packaged app needs nothing outside app.asar;
// the main process reads this file from the asar and starts it with
// new Worker(code, { eval: true }).
var worker = {
  target: "node",
  entry: {
    excelWorker: "./app/excel/excelImportWorker.ts",
  },
  externalsPresets: { node: true },
  node: {
    __dirname: false,
    __filename: false,
  },
};
function merge(config, env) {
  var merged = Object.assign({}, env, config);
  merged.plugins = (config.plugins || []).concat(env.plugins || []);
  return merged;
}

const configMap = {
  development: [
    merge(app, development()),
    merge(render, development()),
    merge(worker, development()),
  ],
  production: [
    merge(app, production()),
    merge(render, production()),
    merge(worker, production()),
  ],
};

module.exports = function (env, argv) {
  let mode;
  if (!argv || !argv.mode) {
    mode = "development";
  } else {
    mode = argv.mode;
  }
  let conf = configMap[mode];
  return conf;
};
