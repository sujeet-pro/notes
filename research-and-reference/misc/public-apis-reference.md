---
title: Public APIs Reference
description: "A short list of public web APIs for prototypes and side projects, with how each one controls access."
date: 2023-11-22
lastVerified: 2027-01-02
tags: ["research-and-reference", misc]
---
# Public APIs Reference

A shortlist of web APIs that are handy for prototypes, demos and learning projects. "Access" is what you need before the first request works. Quotas and prices change often, so read the linked page before building anything you care about.

## Before you depend on one

- **Keep secret keys on the server.** A key shipped in browser or mobile code is public. Proxy the call instead.
- **Cache responses.** It keeps you inside the quota and keeps your app working through short outages.
- **Handle `429 Too Many Requests`** with backoff rather than an immediate retry.
- **Check the terms.** Free often means non-commercial or attribution required.

## Test data

| API | Access | Notes |
| :--- | :--- | :--- |
| [JSONPlaceholder](https://jsonplaceholder.typicode.com/) | None | Fake REST resources for prototypes and tutorials |
| [REST Countries](https://restcountries.com/) | API key | Country data. Use v5; the older keyless versions (such as v3.1) are retired |

## Weather

| API | Access | Notes |
| :--- | :--- | :--- |
| [OpenWeather](https://openweathermap.org/) | API key | Current conditions, forecasts and history; has a free allowance |
| [Weather Underground](https://www.wunderground.com/) | Signed-in account | Key management sits behind the member login |

## News and books

| API | Access | Notes |
| :--- | :--- | :--- |
| [New York Times APIs](https://developer.nytimes.com/apis) | API key | Article search, top stories and more |
| [Google Books](https://developers.google.com/books) | API key; OAuth for private data | Volume search and user bookshelves |
| [Open Library](https://openlibrary.org/developers/api) | None | Send a `User-Agent` with contact details if you call it regularly |

## Movies and video

| API | Access | Notes |
| :--- | :--- | :--- |
| [The Movie Database (TMDb)](https://developer.themoviedb.org/docs/getting-started) | API key | Films, TV, people and images |
| [IMDb](https://developer.imdb.com/) | Commercial licence | A paid data product, not a hobby API |
| [Rotten Tomatoes collection](https://rapidapi.com/collection/rotten-tomatoes-api) | RapidAPI key | Third-party listings, not an official API |
| [YouTube Data API](https://developers.google.com/youtube/v3) | API key; OAuth for user data | Search, videos, channels, playlists; quota-based |

## Web search

| API | Access | Notes |
| :--- | :--- | :--- |
| [Google Custom Search JSON API](https://developers.google.com/custom-search/v1/overview) | Existing customers only | Closed to new customers, with discontinuation [set for 1 January 2027](https://programmablesearchengine.googleblog.com/2026/01/updates-to-our-web-search-products.html). Do not build on it |

## E-commerce

These act on a store you own or have been granted access to.

| API | Access | Notes |
| :--- | :--- | :--- |
| [Shopify](https://shopify.dev/docs/api) | Access token with scopes | Admin, Storefront and other APIs |
| [WooCommerce](https://woocommerce.com/document/woocommerce-rest-api/) | Consumer key and secret | Keys are generated inside the store |
| [Adobe Commerce (Magento)](https://developer.adobe.com/commerce/webapi/rest/) | OAuth 1.0a or tokens | REST API for the Magento platform |

## Animals

| API | Access | Notes |
| :--- | :--- | :--- |
| [The Dog API](https://thedogapi.com/) | API key for full use | Images and breed data |
| [Dog CEO](https://dog.ceo/dog-api/) | None | Open-source dog pictures |
| [The Cat API](https://thecatapi.com/) | API key for full use | Images and breed data |

## Words, quotes and jokes

| API | Access | Notes |
| :--- | :--- | :--- |
| [Merriam-Webster](https://dictionaryapi.com/) | API key | Free for non-commercial use within limits |
| [Oxford Dictionaries](https://developer.oxforddictionaries.com/) | Registration | Definitions, pronunciations, translations |
| [ZenQuotes](https://zenquotes.io/) | None for basic use | Attribution required without a key |
| [JokeAPI](https://sv443.net/jokeapi/v2/) | None | Category filters and a safe mode; rate limited |
| [DadJokes.io](https://dadjokes.io/) | RapidAPI key | Dad jokes behind a marketplace key |

## GIFs

| API | Access | Notes |
| :--- | :--- | :--- |
| [GIPHY](https://developers.giphy.com/docs/api) | API key | New keys start rate limited until upgraded for production |
